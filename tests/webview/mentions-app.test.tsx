// @vitest-environment jsdom
// SPEC-CHAT-09, FR-CTX-02, FR-SUB-06 (#169): the @-mentions in the app, with the release's source
// and a fake host. The query goes 50 ms after the last keystroke with a rising number; only the
// answer to the newest applies; 0, 1 and 50 entries in two groups; Enter while the entries load
// does nothing (no send, no accept, nothing reaches VS Code), then Enter accepts; a pick names the
// entry by its key; an agent chip says what it does.
import { act, fireEvent, screen, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type HostMessage,
  type InitMessage,
  MAX_MENTION_DESCRIPTION_LENGTH,
  MAX_MENTION_QUERY_LENGTH,
  type MentionResultsMessage,
  PROTOCOL,
  type ViewMention,
} from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';
import { MENTION_DEBOUNCE_MS } from '../../src/webview/input/mentions';
import { viewMentionOf } from '../../src/webview/state';

const strings = chatStrings((key, ...args) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
);

const init: InitMessage = {
  type: 'init',
  protocol: PROTOCOL,
  sessionID: 'ses_a',
  language: 'en',
  strings,
  theme: 'dark',
  session: {
    id: 'ses_a',
    title: 'Mentions',
    status: 'idle',
    statusText: 'Idle',
    icon: 'circle-outline',
    presence: 'known',
  },
  connection: { state: 'connected', text: '', retry: false },
  history: { older: false, loadingOlder: false },
  messages: [],
};

const results = (seq: number, entries: ViewMention[]): MentionResultsMessage => ({
  type: 'mentionResults',
  protocol: PROTOCOL,
  seq,
  entries,
});

const fileEntry = (index: number): ViewMention => ({
  key: index.toString(36),
  kind: 'file',
  label: `src/file${String(index)}.ts`,
});

describe('the @-mentions in the input box (SPEC-CHAT-09, #169)', () => {
  let root: HTMLElement;
  let stop: (() => void) | undefined;
  let posted: Record<string, unknown>[];
  let forwarded: string[];
  const onWindowKey = (event: KeyboardEvent) => forwarded.push(event.key);
  const api = {
    postMessage: (message: unknown) => posted.push(message as Record<string, unknown>),
    getState: () => undefined,
    setState: () => undefined,
  };
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  const field = () =>
    document.querySelector<HTMLTextAreaElement>('[data-oc-id="chat.input"]') as HTMLTextAreaElement;
  const type = (text: string) =>
    act(() => {
      fireEvent.input(field(), { target: { value: text } });
    });
  /** True if the key kept its default (not prevented). */
  const press = async (key: string) => {
    let kept = false;
    await act(() => {
      kept = fireEvent.keyDown(field(), { key });
    });
    return kept;
  };
  const wait = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const queries = () => posted.filter((message) => message.type === 'mentionQuery');
  const picks = () => posted.filter((message) => message.type === 'mentionPick');
  const popup = () => document.querySelector('[data-oc-id="chat.completion"]');
  const options = () => [...document.querySelectorAll('[data-oc-id="chat.completion-option"]')];
  const status = () => document.querySelector('[data-oc-id="chat.completion-status"]');

  beforeEach(async () => {
    vi.useFakeTimers();
    posted = [];
    forwarded = [];
    root = document.createElement('div');
    document.body.append(root);
    window.addEventListener('keydown', onWindowKey);
    stop = start(api, root);
    await host(init);
    field().focus();
  });

  afterEach(() => {
    window.removeEventListener('keydown', onWindowKey);
    stop?.();
    stop = undefined;
    root.remove();
    vi.useRealTimers();
  });

  it('asks 50 ms after the last keystroke, with a rising number: one query for a burst', async () => {
    await type('@s');
    await type('@sr');
    await type('@src');
    expect(queries()).toEqual([]);
    expect(status()?.getAttribute('data-oc-state')).toBe('searching');
    await wait(MENTION_DEBOUNCE_MS);
    expect(queries()).toEqual([{ type: 'mentionQuery', sessionID: 'ses_a', seq: 3, query: 'src' }]);
  });

  it('0 entries: "No matches"; Enter then sends as without the popup', async () => {
    await type('Look at @zzz');
    await wait(MENTION_DEBOUNCE_MS);
    await host(results(1, []));
    expect(status()?.getAttribute('data-oc-state')).toBe('no-matches');
    expect(await press('Enter')).toBe(false);
    expect(forwarded).toEqual(['Enter']);
  });

  // SPEC-CHAT-09 AC-4
  it('1 entry, then 50 in two groups, files and folders first, a subagent with its own icon', async () => {
    await type('@a');
    await wait(MENTION_DEBOUNCE_MS);
    await host(results(1, [fileEntry(0)]));
    expect(options()).toHaveLength(1);
    await type('@ab');
    await wait(MENTION_DEBOUNCE_MS);
    await host(
      results(2, [
        ...Array.from({ length: 48 }, (_, index) => fileEntry(index)),
        { key: '1c', kind: 'folder', label: 'src/' },
        { key: '1d', kind: 'agent', label: 'reviewer', description: 'Reviews code' },
      ]),
    );
    expect(options()).toHaveLength(50);
    const list = screen.getByRole('listbox', { name: 'Mentions' });
    const groups = within(list).getAllByRole('group');
    expect(
      groups.map((group) => group.getAttribute('aria-label') ?? group.textContent),
    ).toHaveLength(2);
    expect(within(groups[1] as HTMLElement).getByRole('option').textContent).toContain('@reviewer');
    expect(
      (groups[1] as HTMLElement).querySelector('[data-oc-id="chat.completion-option-icon"]')
        ?.className,
    ).toContain('codicon-hubot');
  });

  it('an answer to an older query never applies: it keeps loading until its own comes', async () => {
    await type('@a');
    await wait(MENTION_DEBOUNCE_MS);
    await type('@ab');
    await wait(MENTION_DEBOUNCE_MS);
    await host(results(1, [fileEntry(0)]));
    expect(options()).toHaveLength(0);
    expect(status()?.getAttribute('data-oc-state')).toBe('searching');
    await host(results(2, [fileEntry(1)]));
    expect(options().map((option) => option.textContent)).toEqual(['src/file1.ts']);
  });

  it('Enter while the entries load does nothing; once they are there, Enter accepts', async () => {
    await type('Fix @src/a');
    // Loading: Enter neither sends nor accepts, and VS Code never sees it.
    expect(await press('Enter')).toBe(false);
    expect(forwarded).toEqual([]);
    expect(field().value).toBe('Fix @src/a');
    expect(popup()).not.toBeNull();
    await wait(MENTION_DEBOUNCE_MS);
    await host(results(1, [{ key: '0', kind: 'file', label: 'src/a.ts' }]));
    // Typed on: the older entries show while the newer load; Enter still waits.
    await type('Fix @src/a.');
    expect(options()).toHaveLength(1);
    expect(await press('Enter')).toBe(false);
    expect(field().value).toBe('Fix @src/a.');
    expect(picks()).toEqual([]);
    await wait(MENTION_DEBOUNCE_MS);
    await host(results(2, [{ key: '0', kind: 'file', label: 'src/a.ts' }]));
    expect(await press('Enter')).toBe(false);
    expect(forwarded).toEqual([]);
    expect(field().value).toBe('Fix @src/a.ts ');
    expect(popup()).toBeNull();
    expect(picks()).toEqual([{ type: 'mentionPick', sessionID: 'ses_a', seq: 2, key: '0' }]);
    // No send went: the host's Send never ran.
    expect(posted.some((message) => message.type === 'send')).toBe(false);
  });

  it('a subagent goes in as @name; the host adds its chip, which says what it does', async () => {
    await type('@rev');
    await wait(MENTION_DEBOUNCE_MS);
    await host(results(1, [{ key: '5', kind: 'agent', label: 'reviewer' }]));
    expect(await press('Tab')).toBe(false);
    expect(field().value).toBe('@reviewer ');
    expect(picks()).toEqual([{ type: 'mentionPick', sessionID: 'ses_a', seq: 1, key: '5' }]);
    await host({
      type: 'addContext',
      protocol: PROTOCOL,
      items: [{ kind: 'agent', name: 'reviewer', label: 'reviewer' }],
    });
    const remove = screen.getByRole('button', { name: 'Remove subagent reviewer' });
    const hint = document.getElementById(remove.getAttribute('aria-describedby') ?? '');
    expect(hint?.textContent).toBe(strings.context?.agentHint);
    expect(hint?.getAttribute('data-oc-state')).toBe('agent');
    // Deleting the `@text` keeps the chip (decision 4.2 a).
    await type('');
    expect(screen.getByRole('button', { name: 'Remove subagent reviewer' })).toBeTruthy();
  });

  it('a query of 256 characters is asked; a longer one opens no popup and asks nothing', async () => {
    const long = 'q'.repeat(MAX_MENTION_QUERY_LENGTH);
    await type(`@${long}`);
    await wait(MENTION_DEBOUNCE_MS);
    expect(queries()).toHaveLength(1);
    await type(`@${long}q`);
    await wait(MENTION_DEBOUNCE_MS);
    expect(popup()).toBeNull();
    expect(queries()).toHaveLength(1);
  });

  it('entries the host never made are dropped: no path is picked by the webview', async () => {
    await type('@a');
    await wait(MENTION_DEBOUNCE_MS);
    await host({
      type: 'mentionResults',
      protocol: PROTOCOL,
      seq: 1,
      entries: [
        { key: '/etc/passwd', kind: 'file', label: 'passwd' },
        { key: '0', kind: 'device', label: 'x' },
        { key: '1', kind: 'file', label: '' },
        { key: '2', kind: 'file', label: 'ok.ts' },
      ],
    } as unknown as HostMessage);
    expect(options().map((option) => option.textContent)).toEqual(['ok.ts']);
  });

  it('a closed popup drops its query on the way', async () => {
    await type('@a');
    expect(await press('Escape')).toBe(false);
    await wait(MENTION_DEBOUNCE_MS);
    expect(queries()).toEqual([]);
  });

  it('an entry whose label has a hidden character is dropped: its text never goes into the message', async () => {
    await type('@a');
    await wait(MENTION_DEBOUNCE_MS);
    await host(
      results(1, [
        { key: '0', kind: 'file', label: 'src/evil\u202Egnp.ts' },
        { key: '1', kind: 'agent', label: `rev${String.fromCodePoint(0xe0041)}` },
        { key: '2', kind: 'file', label: 'src/zero\u200Bwidth.ts' },
        { key: '3', kind: 'file', label: 'ok.ts' },
      ]),
    );
    expect(options().map((option) => option.textContent)).toEqual(['ok.ts']);
  });
});

describe('viewMentionOf: what the webview takes of an entry (SPEC-CHAT-09, #169)', () => {
  it('0, 1 and very long descriptions: cut to 300 code points, never inside a surrogate pair', () => {
    const entry = { key: '0', kind: 'agent', label: 'reviewer' };
    expect(viewMentionOf({ ...entry, description: '' })).toEqual(entry);
    expect(viewMentionOf({ ...entry, description: 'x' })).toEqual({ ...entry, description: 'x' });
    const emoji = '\u{1F600}'.repeat(400);
    const cut = viewMentionOf({ ...entry, description: emoji })?.description ?? '';
    expect([...cut]).toHaveLength(MAX_MENTION_DESCRIPTION_LENGTH);
    expect(cut).toBe('\u{1F600}'.repeat(MAX_MENTION_DESCRIPTION_LENGTH));
  });

  it('drops a label with a hidden character, and a description with one', () => {
    for (const label of [
      'a\u202Eb',
      'a\u200Bb',
      `a${String.fromCodePoint(0xe0020)}`,
      'a\nb',
      'a\uD800',
    ]) {
      expect(viewMentionOf({ key: '0', kind: 'file', label })).toBeUndefined();
    }
    expect(
      viewMentionOf({ key: '0', kind: 'agent', label: 'r', description: 'Says \u202Eon' }),
    ).toEqual({ key: '0', kind: 'agent', label: 'r' });
    // The host escapes them (`\u{202E}` as text): that description stays.
    expect(
      viewMentionOf({ key: '0', kind: 'agent', label: 'r', description: 'Says \\u{202E}on' }),
    ).toEqual({ key: '0', kind: 'agent', label: 'r', description: 'Says \\u{202E}on' });
  });
});
