// @vitest-environment jsdom
// SPEC-CHAT-02, -06, -11, -17, SPEC-PLAT-01..03, FR-UI-01: the webview app in jsdom, driven by
// host messages as the controller sends them, queried by role as a screen reader sees it.
import { act, fireEvent, screen, within } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChatStrings,
  HostMessage,
  InitMessage,
  ViewMessage,
  ViewTool,
} from '../../src/chat/protocol';
import { PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { SAVE_DELAY_MS, start } from '../../src/webview/app';
import { format, restoredState } from '../../src/webview/state';
import { layOut, scrollTo } from './layout';

const ROOT = join(import.meta.dirname, '..', '..');
const read = (file: string) =>
  JSON.parse(readFileSync(join(ROOT, file), 'utf8')) as Record<string, string>;

/** The texts as the host sends them, translated with a bundle as `vscode.l10n.t` does. */
function strings(bundle: Record<string, string> | undefined): ChatStrings {
  return chatStrings((key, ...args) =>
    (bundle?.[key] ?? key).replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
  );
}

const MESSAGES: ViewMessage[] = [
  { id: 'msg_1', role: 'user', text: 'Fix the build' },
  {
    id: 'msg_2',
    role: 'assistant',
    parts: [
      { kind: 'reasoning', text: 'Look at the log', state: 'done' },
      { kind: 'text', text: '<img src=x onerror=alert(1)> is shown as text', state: 'done' },
      {
        kind: 'tool',
        id: 'call_1',
        name: 'read',
        status: 'completed',
        icon: 'file',
        target: 'src/a.ts',
        input: '{"path": "src/a.ts"}',
        output: '1: a',
      },
    ],
  },
];

function init(extra: Partial<InitMessage> = {}): InitMessage {
  return {
    type: 'init',
    protocol: PROTOCOL,
    sessionID: 'ses_a',
    language: 'en',
    strings: strings(undefined),
    theme: 'dark',
    session: {
      id: 'ses_a',
      title: 'Fix the build',
      status: 'working',
      statusText: 'Working',
      icon: 'sync~spin',
      presence: 'known',
    },
    connection: { state: 'connected', text: '', retry: false },
    history: { older: false, loadingOlder: false },
    messages: MESSAGES,
    ...extra,
  };
}

describe('chat editor webview', () => {
  let posted: unknown[];
  let saved: unknown[];
  let restored: unknown;
  let stop: (() => void) | undefined;
  let root: HTMLElement;

  const api = {
    postMessage: (message: unknown) => posted.push(message),
    getState: () => restored,
    setState: (state: unknown) => saved.push(state),
  };
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  const run = async (message: HostMessage = init()) => {
    stop = start(api, root);
    await host(message);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    posted = [];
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

  it('says ready, and shows nothing before init', () => {
    stop = start(api, root);
    expect(posted).toEqual([{ type: 'ready' }]);
    expect(root.textContent).toBe('');
  });

  it('renders the header, the history as a log of articles and the input box from init (SPEC-CHAT-02)', async () => {
    await run();
    expect(screen.getByRole('heading', { level: 1, name: 'Fix the build' })).toBeTruthy();
    expect(screen.getByText('Working')).toBeTruthy();
    const log = screen.getByRole('log', { name: 'Messages' });
    const articles = within(log).getAllByRole('article');
    expect(articles).toHaveLength(2);
    expect(within(articles[0] as HTMLElement).getByRole('heading', { name: 'You' })).toBeTruthy();
    expect(
      within(articles[1] as HTMLElement).getByRole('heading', { name: 'OpenCode' }),
    ).toBeTruthy();
    expect(within(log).getByRole('button', { name: 'Thinking' })).toBeTruthy();
    expect(within(log).getByRole('button', { name: /^read src\/a\.ts/ })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Message to OpenCode' })).toBeTruthy();
    // The input box comes after the history: fixed at the bottom by the grid of the page.
    const textbox = screen.getByRole('textbox');
    expect(log.compareDocumentPosition(textbox) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows model output as plain text, never as HTML (SPEC-CHAT-03 AC-3)', async () => {
    await run();
    expect(screen.getByText('<img src=x onerror=alert(1)> is shown as text')).toBeTruthy();
    expect(root.querySelector('img')).toBeNull();
  });

  it('shows the German texts the host sends (SPEC-PLAT-01 AC-1)', async () => {
    const de = read('l10n/bundle.l10n.de.json');
    await run(init({ strings: strings(de), language: 'de', messages: [] }));
    expect(screen.getByRole('log', { name: 'Nachrichten' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Nachricht an OpenCode' })).toBeTruthy();
    expect(screen.getByText('Noch keine Nachrichten.')).toBeTruthy();
    expect(document.documentElement.lang).toBe('de');
    await host(
      init({
        strings: strings(de),
        session: { ...init().session, presence: 'deleted' },
      }),
    );
    expect(screen.getByText('Diese Sitzung wurde gelöscht.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Schließen' })).toBeTruthy();
  });

  it('reaches every control with Tab in visual order (SPEC-PLAT-02)', async () => {
    await run(
      init({ connection: { state: 'disconnected', text: 'OpenCode disconnected', retry: true } }),
    );
    const focusable = [
      ...root.querySelectorAll<HTMLElement>('button, textarea, a[href], [tabindex]'),
    ].filter((element) => element.tabIndex >= 0);
    // Retry, the history, the Thinking and the tool block in it, the input box.
    expect(focusable.map((element) => element.getAttribute('role') ?? element.tagName)).toEqual([
      'BUTTON',
      'log',
      'BUTTON',
      'BUTTON',
      'TEXTAREA',
    ]);
    expect(focusable.every((element) => element.tabIndex === 0)).toBe(true);
    expect(focusable[0]?.textContent).toBe('Retry');
  });

  it('runs a contributed command for every button (FR-UI-01)', async () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      contributes: { commands: { command: string }[] };
    };
    const contributed = manifest.contributes.commands.map((entry) => entry.command);
    const actions = Object.values(WEBVIEW_ACTIONS);
    for (const { command } of actions) expect(contributed).toContain(command);

    // Every state that has buttons: disconnected (Retry), a history with a code block, an
    // expanded tool block with a long output and scrolled up (Copy, the blocks, Show all, Jump
    // to latest), and deleted (Close).
    const long = Array.from({ length: 250 }, (_, index) => `line ${String(index)}`).join('\n');
    const messages: ViewMessage[] = [
      ...MESSAGES,
      {
        id: 'msg_3',
        role: 'assistant',
        parts: [
          { kind: 'text', text: '```ts\nconst a = 1;\n```', state: 'done' },
          { ...(MESSAGES[1]?.parts?.[2] as ViewTool), id: 'call_2', output: long },
          { kind: 'unknown', type: 'future', json: '{}' },
        ],
      },
    ];
    stop = start(api, root);
    const seen = new Set<string>();
    const check = () => {
      for (const button of screen.getAllByRole('button')) {
        // The button's element ID names its action.
        const element = button.getAttribute('data-oc-id') ?? '';
        const action = actions.find((candidate) =>
          (candidate.elements as readonly string[]).includes(element),
        );
        expect(action, `${button.textContent ?? ''} (${element})`).toBeDefined();
        posted = [];
        fireEvent.click(button);
        expect(posted).toHaveLength(1);
        const { text, block, ...rest } = posted[0] as { text?: unknown; block?: unknown };
        expect(rest).toEqual({ type: 'command', command: action?.command, sessionID: 'ses_a' });
        // Exactly the argument its action takes.
        expect(typeof text, element).toBe(
          action && 'arg' in action && action.arg === 'text' ? 'string' : 'undefined',
        );
        expect(typeof block, element).toBe(
          action && 'arg' in action && action.arg === 'block' ? 'string' : 'undefined',
        );
        seen.add(action?.command ?? '');
      }
    };
    await host(init({ connection: { state: 'disconnected', text: 'x', retry: true }, messages }));
    await host({
      type: 'run',
      protocol: PROTOCOL,
      action: 'toggleBlock',
      block: 'msg_3/tool/call_2',
    });
    scrollTo(
      layOut(screen.getByRole('log'), { scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 }) &&
        screen.getByRole('log'),
      1000,
    );
    await act(() => undefined);
    check();
    await host(init({ session: { ...init().session, presence: 'deleted' } }));
    check();
    expect([...seen].sort()).toEqual(actions.map((action) => action.command).sort());
  });

  it('applies patches: changed messages, the order, the header (SPEC-API-10)', async () => {
    await run();
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...init().session, title: 'Renamed', statusText: 'Idle' },
      messages: [
        {
          id: 'msg_3',
          role: 'assistant',
          parts: [{ kind: 'text', text: 'Next', state: 'streaming' }],
          streaming: true,
        },
      ],
      order: ['msg_1', 'msg_2', 'msg_3'],
    });
    expect(screen.getByRole('heading', { level: 1, name: 'Renamed' })).toBeTruthy();
    expect(screen.getAllByRole('article')).toHaveLength(3);
    expect(screen.getByText('Next')).toBeTruthy();
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      messages: [
        {
          id: 'msg_3',
          role: 'assistant',
          parts: [{ kind: 'text', text: 'Next step', state: 'done' }],
        },
      ],
    });
    expect(screen.getByText('Next step')).toBeTruthy();
    await host({ type: 'patch', protocol: PROTOCOL, order: ['msg_3'] });
    expect(screen.getAllByRole('article')).toHaveLength(1);
  });

  it('ignores messages of another protocol', async () => {
    await run();
    await host({ ...init(), protocol: PROTOCOL + 1, session: { ...init().session, title: 'X' } });
    expect(screen.getByRole('heading', { level: 1, name: 'Fix the build' })).toBeTruthy();
  });

  it('shows the connection state when not connected, and "This session was deleted." with Close', async () => {
    await run(
      init({
        connection: { state: 'connecting', text: 'OpenCode connecting', retry: false },
        messages: [],
      }),
    );
    expect(screen.getByRole('status').textContent).toBe('OpenCode connecting');
    expect(screen.queryByRole('button')).toBeNull();
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...init().session, presence: 'deleted' },
    });
    expect(screen.getByRole('alert').textContent).toContain('This session was deleted.');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('log')).toBeNull();
  });

  it('focuses the input box on focusInput (SPEC-SES-02 AC-1)', async () => {
    await run();
    await host({ type: 'focusInput', protocol: PROTOCOL });
    expect(document.activeElement).toBe(screen.getByRole('textbox'));
  });

  it('focuses once per focusInput, not again when the input box is rendered anew', async () => {
    await run();
    await host({ type: 'focusInput', protocol: PROTOCOL });
    screen.getByRole('log').focus();
    // The input box goes (deleted) and comes back (a new snapshot has the session again).
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...init().session, presence: 'deleted' },
    });
    await host({ type: 'patch', protocol: PROTOCOL, session: init().session });
    expect(screen.getByRole('textbox')).toBeTruthy();
    expect(document.activeElement).not.toBe(screen.getByRole('textbox'));
    await host({ type: 'focusInput', protocol: PROTOCOL });
    expect(document.activeElement).toBe(screen.getByRole('textbox'));
  });

  it('moves the focus to Close when the deleted notice replaces the focused input box', async () => {
    await run();
    screen.getByRole('textbox').focus();
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...init().session, presence: 'deleted' },
    });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));
  });

  it('leaves the focus alone when the input box did not have it', async () => {
    await run();
    screen.getByRole('log').focus();
    await host({
      type: 'patch',
      protocol: PROTOCOL,
      session: { ...init().session, presence: 'deleted' },
    });
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'Close' }));
  });

  it('follows the theme the host sends (SPEC-CHAT-17)', async () => {
    await run();
    expect(document.body.dataset.theme).toBe('dark');
    await host({ type: 'theme', protocol: PROTOCOL, theme: 'highContrastLight' });
    expect(document.body.dataset.theme).toBe('highContrastLight');
  });

  it('never navigates on a link: http(s) goes to the host, other schemes stay inert (SPEC-CHAT-11)', async () => {
    await run();
    const links = ['https://opencode.ai/', 'command:opencode.auth.login'].map((href) => {
      const link = document.createElement('a');
      link.href = href;
      link.textContent = href;
      screen.getByRole('log').append(link);
      return link;
    });
    posted = [];
    for (const link of links) {
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      link.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
    // The host checks the scheme (checks.ts) and opens only the first.
    expect(posted).toEqual([
      { type: 'openLink', url: 'https://opencode.ai/' },
      { type: 'openLink', url: 'command:opencode.auth.login' },
    ]);
  });

  describe('view state (SPEC-CHAT-01, SPEC-CHAT-06)', () => {
    it('saves the session ID at once on init, so the serializer can restore the editor', async () => {
      await run();
      expect(saved).toEqual([
        { protocol: PROTOCOL, sessionID: 'ses_a', draft: '', contextItems: [] },
      ]);
      expect(posted.at(-1)).toEqual({ type: 'stateSaved', state: saved[0] });
    });

    it('keeps the draft with setState on every change, and tells the host 300 ms after the last one and on hide', async () => {
      await run();
      saved = [];
      const reports = () =>
        posted.filter((message) => (message as { type?: string }).type === 'stateSaved');
      posted = [];
      const textbox = screen.getByRole('textbox');
      fireEvent.input(textbox, { target: { value: 'half' } });
      expect(saved).toMatchObject([{ sessionID: 'ses_a', draft: 'half' }]);
      vi.advanceTimersByTime(SAVE_DELAY_MS - 1);
      fireEvent.input(textbox, { target: { value: 'half a thought' } });
      expect(saved.at(-1)).toMatchObject({ draft: 'half a thought' });
      vi.advanceTimersByTime(SAVE_DELAY_MS - 1);
      expect(reports()).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(reports()).toMatchObject([{ state: { draft: 'half a thought' } }]);
      fireEvent.input(textbox, { target: { value: 'more' } });
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      expect(reports().at(-1)).toMatchObject({ state: { draft: 'more' } });
      vi.advanceTimersByTime(SAVE_DELAY_MS);
      expect(reports()).toHaveLength(2);
    });

    it('restores the draft after a reload or a hide (SPEC-CHAT-06 AC-1)', async () => {
      restored = { protocol: PROTOCOL, sessionID: 'ses_a', draft: 'kept', contextItems: [] };
      await run();
      expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('kept');
    });

    it('appends a draft handed over from a merged chat editor and keeps it at once', async () => {
      restored = { protocol: PROTOCOL, sessionID: 'ses_a', draft: 'mine', contextItems: [] };
      await run();
      saved = [];
      await host({ type: 'addDraft', protocol: PROTOCOL, text: 'from the other tab' });
      expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe(
        'mine\n\nfrom the other tab',
      );
      expect(saved).toMatchObject([{ draft: 'mine\n\nfrom the other tab' }]);
    });

    it('keeps only the draft of a state of another protocol', () => {
      const anchor = { messageID: 'msg_1', offset: 3 };
      expect(
        restoredState({
          protocol: PROTOCOL,
          sessionID: 's',
          draft: 'a',
          contextItems: [],
          scrollAnchor: anchor,
        }),
      ).toEqual({ draft: 'a', contextItems: [], scrollAnchor: anchor });
      expect(
        restoredState({
          protocol: 0,
          sessionID: 's',
          draft: 'a',
          contextItems: [1],
          scrollAnchor: anchor,
        }),
      ).toEqual({ draft: 'a' });
      expect(restoredState('junk')).toEqual({});
    });
  });

  it('fills {0} in the texts', () => {
    expect(format('Tool: {0}', 'read')).toBe('Tool: read');
    expect(format('{1} {0}', 'a')).toBe('{1} a');
  });
});
