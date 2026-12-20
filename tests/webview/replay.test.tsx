// @vitest-environment jsdom
// The events of a real turn (fixtures/render-turn.json, recorded from OpenCode 2.4.2 and the mock
// LLM by tests/contract/rendering.test.ts) through the extension's own store, view and patches
// into the webview, event by event as the stream delivers them (SPEC-API-10): streaming text and
// reasoning, read, shell and failing tool calls, and the durable history of the same turn.
import { act, screen, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { type HostMessage, PROTOCOL } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import {
  PatchTracker,
  type ViewState,
  viewConnection,
  viewHistory,
  viewMessage,
  viewMessages,
  viewSession,
} from '../../src/chat/view';
import { SessionStore } from '../../src/store/store';
import { start } from '../../src/webview/app';
import fixture from './fixtures/render-turn.json';

/** The l10n of the host with the English bundle: the key with its arguments filled in. */
const t = (key: string, ...args: (string | number | boolean)[]) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));

const events: ApiEvent[] = (fixture.events as unknown as Json[]).map((raw) => ({
  type: String(raw.type),
  id: String(raw.id),
  created: Number(raw.created),
  data: raw.data as Json,
  raw,
}));
const sessionID = String(events[0]?.data.sessionID);

describe(`a recorded turn of OpenCode ${fixture.opencode}`, () => {
  let root: HTMLElement;
  let stop: () => void;
  let store: SessionStore;
  let tracker: PatchTracker;

  const head = () => ({
    session: viewSession(store, { sessionID, deleted: false, folder: undefined, t }),
    connection: viewConnection({ state: 'connected' }, t),
    history: viewHistory(false, false),
  });
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  /** What the controller does on a flush (editors.ts): a patch of what changed. */
  const flush = async () => {
    const patch = tracker.patch(head(), {
      messages: store.messages(sessionID),
      version: (id) => store.messageVersion(sessionID, id),
      view: (message) => viewMessage(message, t),
    });
    if (patch) await host(patch);
  };

  beforeEach(async () => {
    root = document.createElement('div');
    document.body.append(root);
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    store.registerOpenSessions(() => [sessionID]);
    store.applyEvent(events[0] as ApiEvent);
    tracker = new PatchTracker();
    stop = start(
      { postMessage: () => undefined, getState: () => undefined, setState: () => undefined },
      root,
    );
    const state: ViewState = { ...head(), messages: viewMessages(store.messages(sessionID), t) };
    tracker.reset(state, (id) => store.messageVersion(sessionID, id));
    await host({
      type: 'init',
      protocol: PROTOCOL,
      sessionID,
      language: 'en',
      strings: chatStrings(t),
      theme: 'dark',
      ...state,
    });
  });

  afterEach(() => {
    stop();
    root.remove();
  });

  const toolButtons = () =>
    within(screen.getByRole('log'))
      .getAllByRole('button')
      .filter((button) => button.getAttribute('data-oc-id') === 'chat.tool-toggle')
      .map((button) => button.getAttribute('aria-label'));

  it('streams the turn: reasoning collapsed from the start, tool blocks, then the answer', async () => {
    let sawThinkingOpen = false;
    let sawThinking = false;
    /** The lengths of the answer while it streamed. */
    const streamed = new Set<number>();
    for (const event of events.slice(1)) {
      store.applyEvent(event);
      await flush();
      const thinking = screen.queryByRole('button', { name: /^(Thinking|Thought)/ });
      if (thinking) sawThinking = true;
      if (thinking?.getAttribute('aria-expanded') === 'true') sawThinkingOpen = true;
      const answer = root.querySelector('[data-oc-id="chat.text-part"][data-oc-state="streaming"]');
      if (answer) streamed.add(answer.textContent?.length ?? 0);
    }
    // The answer grew delta by delta.
    expect(streamed.size).toBeGreaterThan(2);
    // SPEC-CHAT-04 AC-2 (#476): collapsed while the step streamed and after it, with how long it
    // took from the times of its events.
    expect(sawThinking).toBe(true);
    expect(sawThinkingOpen).toBe(false);
    expect(
      screen
        .getByRole('button', { name: /^Thought, [\d.]+ s, [\d:]+ [AP]M/ })
        .getAttribute('aria-expanded'),
    ).toBe('false');
    // One block per call, collapsed, with its target, status and duration (SPEC-CHAT-04 AC-1).
    expect(toolButtons()).toEqual([
      expect.stringMatching(/^read notes\.txt, Done, [\d.]+ s, [\d:]+ [AP]M(, on .+)?$/),
      expect.stringMatching(/^shell echo hello, Done, [\d.]+ s, [\d:]+ [AP]M(, on .+)?$/),
      expect.stringMatching(/^read missing\.txt, Failed, [\d.]+ s, [\d:]+ [AP]M(, on .+)?$/),
    ]);
    const log = screen.getByRole('log');
    expect(within(log).getByRole('heading', { level: 4, name: 'Result' })).toBeTruthy();
    expect(within(log).getByRole('table')).toBeTruthy();
    expect(within(log).getAllByRole('checkbox', { name: 'Task' })).toHaveLength(2);
    expect(log.querySelector('pre code')?.textContent).toBe(
      'const answer: number = 42;\nconsole.log(`<b>${answer}</b>`);',
    );
    // SPEC-CHAT-03 AC-3, from a real stream: the XSS string is text.
    expect(within(log).getByText('<img src=x onerror=alert(1)>', { exact: false })).toBeTruthy();
    expect(root.querySelector('img')).toBeNull();
    expect(
      within(log)
        .getAllByRole('link')
        .map((link) => link.getAttribute('href')),
    ).toEqual(['https://opencode.ai/docs', 'https://opencode.ai/logo.png']);
  });

  it('expands a recorded read: its input and the file it read', async () => {
    for (const event of events.slice(1)) store.applyEvent(event);
    await flush();
    const read = screen.getByRole('button', { name: /^read notes\.txt/ });
    await host({
      type: 'run',
      protocol: PROTOCOL,
      action: 'toggleBlock',
      block: read.getAttribute('data-block') ?? '',
    });
    const details = document.getElementById(
      read.getAttribute('aria-controls') ?? '',
    ) as HTMLElement;
    expect(within(details).getByText(/"path": "notes.txt"/)).toBeTruthy();
    expect(within(details).getByText(/1: contract/)).toBeTruthy();
  });

  it('shows the durable history of the same turn as the events built it', async () => {
    for (const event of events.slice(1)) store.applyEvent(event);
    await flush();
    const live = screen.getByRole('log').textContent;
    store.applyHistory(sessionID, fixture.history.data, []);
    await flush();
    expect(screen.getByRole('log').textContent).toBe(live);
  });
});
