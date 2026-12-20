// @vitest-environment jsdom
// SPEC-CHAT-04 AC-7, AC-8 (issue 476), FR-CHAT-02, NFR-UX-01: "Thinking" is collapsed from the start; while a part
// streams, its row counts the seconds ("Thinking… 12 s"), once a second, only while it streams and
// the view is visible; reduced motion keeps the counter.
import { act, fireEvent, screen, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostMessage, InitMessage, ViewMessage, ViewPart } from '../../src/chat/protocol';
import { PROTOCOL } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import de from '../../l10n/bundle.l10n.de.json';
import { start } from '../../src/webview/app';
import { clockText, seenText } from './seen';
import { thinkingElapsed, THINKING_TICK_MS } from '../../src/webview/parts';

process.env.TZ = 'UTC';

/** 09:41:03 UTC on 6 December 2026. */
const AT = Date.UTC(2026, 11, 6, 9, 41, 3);

const assistant = (
  id: string,
  parts: ViewPart[],
  extra: Partial<ViewMessage> = {},
): ViewMessage => ({ id, role: 'assistant', parts, ...extra });
const thinking = (extra: Partial<ViewPart> = {}): ViewPart =>
  ({
    kind: 'reasoning',
    text: 'Weighing options',
    state: 'streaming',
    at: AT,
    ...extra,
  }) as ViewPart;
const answer = (value = 'Answer'): ViewPart => ({ kind: 'text', text: value, state: 'done' });

describe('Thinking: collapsed, with a live counter (#476)', () => {
  let root: HTMLElement;
  let stop: (() => void) | undefined;
  const api = {
    postMessage: () => undefined,
    getState: () => undefined,
    setState: () => undefined,
  };
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  const show = async (messages: ViewMessage[], language = 'en') => {
    stop = start(api, root);
    const strings =
      language === 'de'
        ? chatStrings((key, ...args) =>
            ((de as Record<string, string>)[key] ?? key).replace(/\{(\d+)\}/g, (_, index: string) =>
              String(args[Number(index)]),
            ),
          )
        : chatStrings((key, ...args) =>
            key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
          );
    const message: InitMessage = {
      type: 'init',
      protocol: PROTOCOL,
      sessionID: 'ses_a',
      language,
      strings,
      theme: 'dark',
      session: {
        id: 'ses_a',
        title: 'Session',
        status: 'idle',
        statusText: 'Idle',
        icon: 'circle-outline',
        presence: 'known',
      },
      connection: { state: 'connected', text: '', retry: false },
      history: { older: false, loadingOlder: false },
      messages,
    };
    await host(message);
  };
  const patch = (messages: ViewMessage[]) => host({ type: 'patch', protocol: PROTOCOL, messages });
  /** Moves the clock and runs the timers due. */
  const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
  const clocks = () =>
    [...root.querySelectorAll('[data-oc-id="chat.reasoning-clock"]')].map(clockText);
  const visibility = async (state: 'visible' | 'hidden') => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    await act(() => void document.dispatchEvent(new Event('visibilitychange')));
  };

  /** The counters' intervals that run (the app has other timers of its own). */
  const running = new Set<unknown>();
  const ticking = () => running.size;
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(AT);
    running.clear();
    const set = globalThis.setInterval;
    const clear = globalThis.clearInterval;
    globalThis.setInterval = ((...args: Parameters<typeof set>) => {
      const id = set(...args);
      if (args[1] === THINKING_TICK_MS) running.add(id);
      return id;
    }) as typeof set;
    globalThis.clearInterval = (id?: Parameters<typeof clear>[0]) => {
      running.delete(id);
      clear(id);
    };
    root = document.createElement('div');
    document.body.append(root);
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    root.remove();
    delete (document as { visibilityState?: unknown }).visibilityState;
    document.body.className = '';
    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
    vi.useRealTimers();
  });

  describe('the seconds', () => {
    it.each([
      [0, '0 s'],
      [999, '0 s'],
      [1000, '1 s'],
      [59_000, '59 s'],
      [59_999, '59 s'],
      [60_000, '1 min 0 s'],
      [3_599_000, '59 min 59 s'],
      [3_600_000, '1 h 0 min'],
      [-5000, '0 s'],
    ])('counts %i ms since the start as "%s"', async (elapsed, text) => {
      vi.setSystemTime(AT + elapsed);
      await show([assistant('msg_1', [thinking()], { streaming: true })]);
      expect(clocks()).toEqual([`Thinking… ${text}`]);
    });

    it('ticks once a second, to 1 s, 59 s and 3,600 s', async () => {
      await show([assistant('msg_1', [thinking()], { streaming: true })]);
      expect(clocks()).toEqual(['Thinking… 0 s']);
      await advance(THINKING_TICK_MS);
      expect(clocks()).toEqual(['Thinking… 1 s']);
      await advance(58 * THINKING_TICK_MS);
      expect(clocks()).toEqual(['Thinking… 59 s']);
      await advance(3541 * THINKING_TICK_MS);
      expect(clocks()).toEqual(['Thinking… 1 h 0 min']);
    });

    it('thinkingElapsed rounds down to whole seconds and is never negative', () => {
      expect(thinkingElapsed(1000, 1000)).toBe(0);
      expect(thinkingElapsed(1000, 2999)).toBe(1000);
      expect(thinkingElapsed(5000, 1000)).toBe(0);
    });

    it('starts at the first time the row shows when the host has no start time', async () => {
      await show([assistant('msg_1', [thinking({ at: undefined })], { streaming: true })]);
      expect(clocks()).toEqual(['Thinking… 0 s']);
      await advance(3 * THINKING_TICK_MS);
      expect(clocks()).toEqual(['Thinking… 3 s']);
    });

    it('is German in German', async () => {
      vi.setSystemTime(AT + 12_000);
      await show([assistant('msg_1', [thinking()], { streaming: true })], 'de');
      expect(clocks()).toEqual(['Denkt nach… 12 s']);
    });
  });

  describe('the rows', () => {
    it('no thinking: no counter, no timer', async () => {
      await show([assistant('msg_1', [answer()])]);
      expect(clocks()).toEqual([]);
      expect(ticking()).toBe(0);
    });

    it('one thinking part with text: collapsed, with a pulsing step dot and the counter in its toggle', async () => {
      await show([assistant('msg_1', [thinking()], { streaming: true })]);
      const toggle = screen.getByRole('button', { name: 'Thinking…, 09:41 AM' });
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      // No text of its own: the counter is drawn, so the visible text of the button is no part of its name.
      expect(toggle.textContent).not.toMatch(/Thinking/);
      expect(seenText(toggle)).toMatch(/^Thinking… 0 s/);
      const part = root.querySelector('[data-oc-id="chat.reasoning-part"]');
      expect(part?.getAttribute('data-oc-state')).toBe('streaming');
      expect(
        part?.querySelector('[data-oc-id="chat.step-dot"]')?.getAttribute('data-oc-state'),
      ).toBe('thinking');
      expect(root.querySelector('[data-oc-id="chat.reasoning-text"]')).toBeNull();
    });

    it('a part without text (Anthropic style): a plain row with the counter, then "Thought"', async () => {
      await show([assistant('msg_1', [thinking({ text: '' })], { streaming: true })]);
      const row = () => root.querySelector('[data-oc-id="chat.reasoning-row"]');
      expect(seenText(row())).toMatch(/^Thinking… 0 s/);
      expect(within(row() as HTMLElement).queryAllByRole('button')).toEqual([]);
      await advance(2 * THINKING_TICK_MS);
      expect(clocks()).toEqual(['Thinking… 2 s']);
      await patch([
        assistant('msg_1', [thinking({ text: '', state: 'done', duration: 2100 }), answer()]),
      ]);
      expect(clocks()).toEqual([]);
      expect(row()?.textContent?.replace(/\s+/g, ' ').trim()).toMatch(/^Thought 2\.1 s/);
      expect(ticking()).toBe(0);
    });

    it('two thinking parts in one answer: each counts from its own start', async () => {
      await show([
        assistant(
          'msg_1',
          [
            thinking({ state: 'done', duration: 4000, at: AT - 10_000 }),
            answer('Between'),
            thinking({ at: AT - 2000 }),
          ],
          { streaming: true },
        ),
      ]);
      // The finished one has no counter; only the running one does.
      expect(clocks()).toEqual(['Thinking… 2 s']);
      expect(ticking()).toBe(1);
      await advance(THINKING_TICK_MS);
      expect(clocks()).toEqual(['Thinking… 3 s']);
    });

    it('two parts streaming at once: two counters, two timers', async () => {
      await show([
        assistant('msg_1', [thinking(), thinking({ at: AT - 5000 })], { streaming: true }),
      ]);
      expect(clocks()).toEqual(['Thinking… 0 s', 'Thinking… 5 s']);
      expect(ticking()).toBe(2);
    });

    it('stops at the end of the part: the toggle reads "Thought", the timer is gone', async () => {
      await show([assistant('msg_1', [thinking()], { streaming: true })]);
      await advance(4 * THINKING_TICK_MS);
      expect(ticking()).toBe(1);
      await patch([
        assistant('msg_1', [thinking({ state: 'done', duration: 4000 }), answer()], {
          streaming: true,
        }),
      ]);
      expect(clocks()).toEqual([]);
      expect(ticking()).toBe(0);
      expect(screen.getByRole('button', { name: /^Thought, 4 s/ })).toBeTruthy();
      await advance(10 * THINKING_TICK_MS);
      expect(screen.getByRole('button', { name: /^Thought, 4 s/ })).toBeTruthy();
    });

    it('a cut-off part (the instance ended) stops too', async () => {
      await show([assistant('msg_1', [thinking()], { streaming: true })]);
      await patch([assistant('msg_1', [thinking({ state: 'incomplete' })], { incomplete: true })]);
      expect(clocks()).toEqual([]);
      expect(ticking()).toBe(0);
    });

    it('200 messages with finished thinking run no timer', async () => {
      const done = Array.from({ length: 200 }, (_, index) =>
        assistant(`msg_${String(index).padStart(3, '0')}`, [
          thinking({ state: 'done', duration: 1000 }),
          answer(`Answer ${String(index)}`),
        ]),
      );
      await show(done);
      expect(clocks()).toEqual([]);
      expect(ticking()).toBe(0);
      // One more that thinks: exactly one timer.
      await patch([assistant('msg_999', [thinking()], { streaming: true })]);
      expect(clocks()).toEqual(['Thinking… 0 s']);
      expect(ticking()).toBe(1);
    });
  });

  // SPEC-CHAT-04 AC-9
  describe('screen readers', () => {
    it('the toggle has the same name across ticks (0 s to 5 s) and the counter is hidden from them', async () => {
      await show([assistant('msg_1', [thinking()], { streaming: true })]);
      const toggle = screen.getByRole('button', { name: 'Thinking…, 09:41 AM' });
      expect(clocks()).toEqual(['Thinking… 0 s']);
      expect(toggle.getAttribute('aria-label')).toBe('Thinking…, 09:41 AM');
      await advance(5 * THINKING_TICK_MS);
      expect(clocks()).toEqual(['Thinking… 5 s']);
      // The same button, the same name: nothing for a focused screen reader to read again.
      expect(screen.getByRole('button', { name: 'Thinking…, 09:41 AM' })).toBe(toggle);
      expect(toggle.getAttribute('aria-label')).toBe('Thinking…, 09:41 AM');
      const clock = toggle.querySelector('[data-oc-id="chat.reasoning-clock"]');
      expect(clock?.getAttribute('aria-hidden')).toBe('true');
      expect(clock?.hasAttribute('aria-live')).toBe(false);
      // The visible text starts with the name's first words (Label in Name).
      expect(seenText(toggle).startsWith('Thinking…')).toBe(true);
    });

    it('the name has no time when the host sent none, and the date when it is not today', async () => {
      await show([assistant('msg_1', [thinking({ at: undefined })], { streaming: true })]);
      expect(screen.getByRole('button', { name: 'Thinking…' })).toBeTruthy();
      await patch([
        assistant('msg_1', [thinking({ at: AT - 2 * 24 * 3_600_000 })], { streaming: true }),
      ]);
      expect(
        screen.getByRole('button', { name: /^Thinking…, 09:41 AM, on Dec 4, 2026$/ }),
      ).toBeTruthy();
    });

    it('German: "Denkt nach…, 09:41"', async () => {
      await show([assistant('msg_1', [thinking()], { streaming: true })], 'de');
      expect(screen.getByRole('button', { name: 'Denkt nach…, 09:41' })).toBeTruthy();
    });

    it('the plain row reads "Thinking…" and its time, never the counter', async () => {
      await show([assistant('msg_1', [thinking({ text: '' })], { streaming: true })]);
      const row = root.querySelector('[data-oc-id="chat.reasoning-row"]');
      const name = row?.querySelector('[data-oc-id="chat.reasoning-name"]');
      expect(name?.textContent).toBe('Thinking…');
      expect(name?.classList.contains('oc-visually-hidden')).toBe(true);
      expect(
        row?.querySelector('[data-oc-id="chat.reasoning-clock"]')?.getAttribute('aria-hidden'),
      ).toBe('true');
      await advance(3 * THINKING_TICK_MS);
      expect(name?.textContent).toBe('Thinking…');
      // An ended part has no hidden name.
      await patch([
        assistant('msg_1', [thinking({ text: '', state: 'done', duration: 3000 }), answer()]),
      ]);
      expect(root.querySelector('[data-oc-id="chat.reasoning-name"]')).toBeNull();
    });

    it('nothing announces Thinking: no live region comes with it', async () => {
      await show([assistant('msg_1', [thinking(), thinking({ text: '' })], { streaming: true })]);
      const part = root.querySelectorAll('[data-oc-id="chat.reasoning-part"]');
      for (const each of part)
        expect(each.querySelector('[aria-live], [role="status"]')).toBeNull();
    });
  });

  describe('the view', () => {
    it('hidden: the counter stops; visible again: it shows the time that passed', async () => {
      await show([assistant('msg_1', [thinking()], { streaming: true })]);
      await advance(2 * THINKING_TICK_MS);
      expect(clocks()).toEqual(['Thinking… 2 s']);
      await visibility('hidden');
      expect(ticking()).toBe(0);
      await advance(30 * THINKING_TICK_MS);
      expect(clocks()).toEqual(['Thinking… 2 s']);
      await visibility('visible');
      expect(clocks()).toEqual(['Thinking… 32 s']);
      expect(ticking()).toBe(1);
      await advance(THINKING_TICK_MS);
      expect(clocks()).toEqual(['Thinking… 33 s']);
    });

    it('a part that starts while the view is hidden does not tick until it shows', async () => {
      await visibility('hidden');
      await show([assistant('msg_1', [thinking()], { streaming: true })]);
      expect(ticking()).toBe(0);
      await visibility('visible');
      expect(ticking()).toBe(1);
    });

    it('unmounting the history leaves no timer behind', async () => {
      await show([assistant('msg_1', [thinking()], { streaming: true })]);
      expect(ticking()).toBe(1);
      stop?.();
      stop = undefined;
      // Preact runs an unmounted effect's cleanup after the next frame.
      await advance(100);
      expect(ticking()).toBe(0);
    });

    it('reduced motion: the counter still ticks (only the pulse goes, in the style sheet)', async () => {
      document.body.classList.add('vscode-reduce-motion');
      await show([assistant('msg_1', [thinking()], { streaming: true })]);
      await advance(3 * THINKING_TICK_MS);
      expect(clocks()).toEqual(['Thinking… 3 s']);
    });
  });

  describe('the toggle', () => {
    it('the user opens it while it streams; it stays open while the text grows and after the end', async () => {
      await show([assistant('msg_1', [thinking()], { streaming: true })]);
      fireEvent.click(screen.getByRole('button', { name: /^Thinking…/ }));
      await host({
        type: 'run',
        protocol: PROTOCOL,
        action: 'toggleBlock',
        block: 'msg_1/reasoning/0',
      });
      expect(screen.getByRole('button', { name: /^Thinking…/ }).getAttribute('aria-expanded')).toBe(
        'true',
      );
      expect(screen.getByText('Weighing options')).toBeTruthy();
      await advance(5 * THINKING_TICK_MS);
      await patch([
        assistant('msg_1', [thinking({ text: 'Weighing options, then more' })], {
          streaming: true,
        }),
      ]);
      expect(screen.getByText('Weighing options, then more')).toBeTruthy();
      expect(clocks()).toEqual(['Thinking… 5 s']);
      await patch([
        assistant('msg_1', [thinking({ state: 'done', duration: 6000 }), answer()], {
          streaming: true,
        }),
      ]);
      expect(screen.getByRole('button', { name: /^Thought/ }).getAttribute('aria-expanded')).toBe(
        'true',
      );
    });
  });
});
