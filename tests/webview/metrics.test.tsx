// @vitest-environment jsdom
// SPEC-CHAT-14, SPEC-CHAT-15, FR-CHAT-23: the clock times, the footer of an answer and the usage
// indicator as a user and a screen reader get them, driven by host messages, queried by role first.
import { act, fireEvent, screen } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HostMessage,
  InitMessage,
  PatchMessage,
  ViewMessage,
  ViewPart,
  ViewSession,
  ViewTokens,
  ViewUsage,
  ViewUsagePart,
} from '../../src/chat/protocol';
import { PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';
import { seenText } from './seen';
import { MessageView } from '../../src/webview/parts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const DE = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', '..', 'l10n', 'bundle.l10n.de.json'), 'utf8'),
) as Record<string, string>;

// The webview shows the clock of the machine; the tests fix it.
process.env.TZ = 'UTC';

/** 09:41:03 UTC on 6 December 2026. */
const AT = Date.UTC(2026, 11, 6, 9, 41, 3);
const TOKENS: ViewTokens = { input: 2100, output: 380, reasoning: 0, cacheRead: 0, cacheWrite: 0 };

const text = (value: string, extra: { at?: number; duration?: number } = {}): ViewPart => ({
  kind: 'text',
  text: value,
  state: 'done',
  ...extra,
});
const user = (id: string, at?: number): ViewMessage => ({
  id,
  role: 'user',
  text: 'Hi',
  ...(at === undefined ? {} : { at }),
});
const answer = (id: string, extra: Partial<ViewMessage> = {}): ViewMessage => ({
  id,
  role: 'assistant',
  parts: [text('Done.')],
  ...extra,
});

describe('metrics, clock times and the usage indicator', () => {
  let posted: unknown[];
  let stop: (() => void) | undefined;
  let root: HTMLElement;
  const api = {
    postMessage: (message: unknown) => posted.push(message),
    getState: () => undefined,
    setState: () => undefined,
  };
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  const strings = (language = 'en', metrics = true) => {
    const made = chatStrings((key, ...args) =>
      ((language === 'de' ? DE[key] : undefined) ?? key).replace(/\{(\d+)\}/g, (_, index: string) =>
        String(args[Number(index)]),
      ),
    );
    if (!metrics) delete made.metrics;
    return made;
  };
  const session = (usage?: ViewUsage, busy = false): ViewSession => ({
    id: 'ses_a',
    title: 'Session',
    status: busy ? 'working' : 'idle',
    statusText: busy ? 'Working' : 'Idle',
    icon: 'circle-outline',
    presence: 'known',
    ...(busy ? { busy: true } : {}),
    ...(usage ? { usage } : {}),
  });
  const show = async (
    messages: ViewMessage[],
    extra: Omit<Partial<InitMessage>, 'type'> & { language?: string; metrics?: boolean } = {},
  ) => {
    const { language = 'en', metrics = true, ...rest } = extra;
    stop = start(api, root);
    await host({
      type: 'init',
      protocol: PROTOCOL,
      sessionID: 'ses_a',
      language,
      strings: strings(language, metrics),
      theme: 'dark',
      session: session(),
      connection: { state: 'connected', text: '', retry: false },
      history: { older: false, loadingOlder: false },
      messages,
      ...rest,
    });
  };
  const patch = (messages: ViewMessage[], extra: Omit<Partial<PatchMessage>, 'type'> = {}) =>
    host({ type: 'patch', protocol: PROTOCOL, messages, ...extra });
  const click = async (button: HTMLElement) => {
    posted = [];
    fireEvent.click(button);
    const sent = posted.at(-1) as { command?: string; block?: string } | undefined;
    const action = Object.values(WEBVIEW_ACTIONS).find((entry) => entry.command === sent?.command);
    if (action && 'run' in action && action.run !== 'copyCode') {
      await host({
        type: 'run',
        protocol: PROTOCOL,
        action: action.run,
        ...(sent?.block !== undefined ? { block: sent.block } : {}),
      });
    }
  };
  const byID = (id: string) => Array.from(root.querySelectorAll(`[data-oc-id="${id}"]`));
  /**
   * What a copy of `node` holds: its text without the screen-reader time, which is
   * `user-select: none` (metrics.css; jsdom does not apply it, `chat.spec.ts` checks it in Chromium).
   */
  const copyable = (node: Element) => {
    const clone = node.cloneNode(true) as Element;
    clone.querySelectorAll('.oc-time-spoken').forEach((spoken) => spoken.remove());
    return (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
  };

  beforeEach(() => {
    // "Today" is the day of the fixed times: a time of another day is read with its date.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(AT + 3_600_000);
    posted = [];
    root = document.createElement('div');
    document.body.append(root);
  });
  afterEach(() => {
    vi.useRealTimers();
    stop?.();
    stop = undefined;
    root.remove();
    document.body.className = '';
  });

  describe('clock times (FR-CHAT-23)', () => {
    /** The pieces of the end of a row, in order,. */
    const pieces = (row: Element | null | undefined) =>
      Array.from(row?.querySelectorAll('[data-oc-id="chat.row-meta"] > *') ?? []).map((node) =>
        node.getAttribute('data-oc-id'),
      );

    // SPEC-CHAT-15 AC-3
    it('shows "09:41 AM" right of a user message and at the end of an answer, read as "at 09:41 AM", with the full time on hover', async () => {
      await show([
        user('msg_u', AT),
        answer('msg_a', {
          step: { created: AT + 1000, completed: AT + 5000 },
          parts: [text('Hello', { at: AT + 1000, duration: 4000 })],
        }),
      ]);
      const stamps = byID('chat.time');
      // The user message and the status row of the answer; the text has none of its own.
      expect(stamps).toHaveLength(2);
      for (const stamp of stamps) {
        expect(stamp.tagName).toBe('TIME');
        expect(stamp.getAttribute('datetime')).toMatch(/^2026-12-06T09:41:0[38]\.000Z$/);
        expect(stamp.querySelector('[data-oc-id="chat.time-text"]')?.getAttribute('title')).toMatch(
          /Dec 6, 2026.*9:41:0[38]\sAM/,
        );
        expect(stamp.querySelector('[data-oc-id="chat.time-text"]')?.textContent).toBe('09:41 AM');
        // Read as "at 09:41 AM" by a visually hidden text, not by an aria-label (browse mode of a
        // screen reader skips it); the visible time is hidden from it; a copy has the visible time only.
        expect(stamp.hasAttribute('aria-label')).toBe(false);
        expect(
          stamp.querySelector('[data-oc-id="chat.time-text"]')?.getAttribute('aria-hidden'),
        ).toBe('true');
        const spoken = stamp.querySelector('[data-oc-id="chat.time-spoken"]');
        expect(spoken?.textContent).toBe('at 09:41 AM');
        expect(spoken?.classList.contains('oc-visually-hidden')).toBe(true);
        expect(spoken?.classList.contains('oc-time-spoken')).toBe(true);
        expect(copyable(stamp)).toBe('09:41 AM');
      }
      expect(copyable(root)).not.toMatch(/\bat \d\d:\d\d/);
    });

    it('writes the time as the display language does: 24 hours in German, read as "um 09:41 Uhr"', async () => {
      await show([user('msg_u', AT)], { language: 'de' });
      expect(byID('chat.time-text')[0]?.textContent).toBe('09:41');
      expect(byID('chat.time-spoken')[0]?.textContent).toBe('um 09:41 Uhr');
      expect(byID('chat.time-text')[0]?.getAttribute('title')).toMatch(/06\.12\.2026, 09:41:03/);
    });

    it('a turn across midnight: each time is its own clock time, the duration the difference', async () => {
      const before = Date.UTC(2026, 11, 6, 23, 59, 50);
      const after = Date.UTC(2026, 11, 7, 0, 0, 10);
      await show([
        user('msg_u', before),
        answer('msg_a', {
          parts: [text('Late')],
          step: { created: before, completed: after },
        }),
      ]);
      expect(byID('chat.time-text').map((node) => node.textContent)).toEqual([
        '11:59 PM',
        '12:00 AM',
      ]);
      expect(byID('chat.time-text')[1]?.getAttribute('title')).toMatch(/Dec 7, 2026/);
      expect(byID('chat.step-duration')[0]?.textContent).toBe('20 s');
    });

    it('0: shows no time without one, and none for a value that is no date', async () => {
      await show([
        user('msg_u'),
        answer('msg_a', {
          parts: [text('x', { at: Number.NaN }), text('y', { at: 8.64e15 + 1 })],
          step: { completed: Number.NaN },
        }),
      ]);
      expect(byID('chat.time')).toHaveLength(0);
      expect(byID('chat.metrics')).toHaveLength(0);
    });

    it('an older host sends no strings: no time, no status row, no indicator', async () => {
      await show(
        [
          user('msg_u', AT),
          answer('msg_a', {
            step: { model: 'm', created: AT, completed: AT + 100, tokens: TOKENS },
          }),
        ],
        { metrics: false, session: session({ tokens: TOKENS, cost: 0.01 }) },
      );
      expect(byID('chat.time')).toHaveLength(0);
      expect(byID('chat.metrics')).toHaveLength(0);
      expect(byID('chat.usage')).toHaveLength(0);
    });

    it('a tool row ends in "Done · 0.12 s · 09:41 AM", the time last; its name has the same figures', async () => {
      await show([
        answer('msg_a', {
          parts: [
            {
              kind: 'tool',
              id: 'call_1',
              name: 'read',
              status: 'completed',
              icon: 'file',
              target: 'a.ts',
              input: '{}',
              output: 'x',
              duration: 120,
              at: AT,
            },
          ],
        }),
      ]);
      const button = screen.getByRole('button', { name: 'read a.ts, Done, 0.12 s, 09:41 AM' });
      expect(button.getAttribute('aria-expanded')).toBe('false');
      const meta = byID('chat.row-meta')[0] as HTMLElement;
      expect(meta.textContent?.replace(/\s+/g, ' ').trim()).toBe('Done 0.12 s 09:41 AM');
      // Outside the button (issue 275), beside it in the row, and not read a second time.
      const row = button.closest('[data-oc-id="chat.tool-row"]');
      expect(button.contains(meta)).toBe(false);
      expect(row?.contains(meta)).toBe(true);
      expect(meta.getAttribute('aria-hidden')).toBe('true');
      expect(pieces(row)).toEqual(['chat.tool-status', 'chat.tool-duration', 'chat.time']);
      expect(byID('chat.time')).toHaveLength(1);
      // The name of the button says it: no extra "at 09:41 AM".
      expect(byID('chat.time-spoken')).toHaveLength(0);
      await click(button);
      expect(byID('chat.time')).toHaveLength(1);
    });

    it('a duration is written in the one format: 63 s is "1 min 3 s" in a tool row, as in the answer', async () => {
      await show([
        answer('msg_a', {
          parts: [
            {
              kind: 'tool',
              id: 'call_1',
              name: 'subagent',
              status: 'completed',
              icon: 'tools',
              input: '{}',
              duration: 63_000,
              at: AT,
            },
          ],
        }),
      ]);
      expect(byID('chat.tool-duration')[0]?.textContent).toBe('1 min 3 s');
    });

    it('a thought: "Thought" on the left, "0.9 s · 09:41 AM" on the right; its name holds the same words (Label in Name)', async () => {
      await show([
        answer('msg_a', {
          parts: [{ kind: 'reasoning', text: 'Look.', state: 'done', at: AT, duration: 900 }],
        }),
      ]);
      const toggle = byID('chat.reasoning-toggle')[0] as HTMLElement;
      expect(toggle.textContent?.replace(/\s+/g, ' ').trim()).toBe('Thought 0.9 s 09:41 AM');
      expect(pieces(toggle)).toEqual(['chat.step-duration', 'chat.time']);
      // No hidden "at 09:41 AM" in the button: the name would read "…0.9 s at 09:41 AM".
      expect(toggle.querySelector('[aria-label]')).toBeNull();
      expect(screen.getByRole('button', { name: 'Thought, 0.9 s, 09:41 AM' })).toBe(toggle);
    });

    // Issue 221: the time of a user message goes below its box. The layout is the E2E test's
    // (user-time.spec.ts); here the reading order: heading, text, then time, for 0, 1 and n messages.
    describe('the time of a user message (issue 221)', () => {
      const order = (article: Element) =>
        [...article.children].map((child) => child.getAttribute('data-oc-id'));

      it('comes after the text, last, for an empty text and for a very long one', async () => {
        await show([
          { id: 'msg_u1', role: 'user', text: '', at: AT },
          { id: 'msg_u2', role: 'user', text: 'x'.repeat(262_144), at: AT + 60_000 },
        ]);
        const articles = byID('chat.user-message');
        expect(articles).toHaveLength(2);
        for (const article of articles) {
          expect(order(article)).toEqual([
            'chat.message-heading',
            'chat.user-text',
            'chat.revert',
            'chat.time',
          ]);
        }
        expect(byID('chat.time-text').map((node) => node.textContent)).toEqual([
          '09:41 AM',
          '09:42 AM',
        ]);
      });

      it('has one time for each of n messages, after the heading and the text', async () => {
        await show([user('msg_u1', AT), user('msg_u2', AT + 60_000), user('msg_u3', AT + 120_000)]);
        const articles = byID('chat.user-message');
        expect(articles).toHaveLength(3);
        for (const article of articles) {
          expect(article.querySelectorAll('[data-oc-id="chat.time"]')).toHaveLength(1);
          expect(order(article).at(-1)).toBe('chat.time');
        }
        expect(byID('chat.time-spoken').map((node) => node.textContent)).toEqual([
          'at 09:41 AM',
          'at 09:42 AM',
          'at 09:43 AM',
        ]);
      });

      it('is left out when the time is not known', async () => {
        await show([user('msg_u1')]);
        expect(byID('chat.user-message')).toHaveLength(1);
        expect(byID('chat.time')).toHaveLength(0);
      });
    });

    it('a thought that streams shows its time and no duration', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(AT + 5000);
      await show([
        answer('msg_a', {
          parts: [{ kind: 'reasoning', text: 'Look.', state: 'streaming', at: AT }],
        }),
      ]);
      const toggle = byID('chat.reasoning-toggle')[0] as HTMLElement;
      expect(pieces(toggle)).toEqual(['chat.time']);
      expect(seenText(toggle)).toBe('Thinking… 5 s 09:41 AM');
    });

    it('a thought of another day is read with its date, the visible text stays the time', async () => {
      vi.setSystemTime(AT + 2 * 86_400_000);
      await show([
        answer('msg_a', {
          parts: [{ kind: 'reasoning', text: 'Look.', state: 'done', at: AT, duration: 900 }],
        }),
      ]);
      const toggle = byID('chat.reasoning-toggle')[0] as HTMLElement;
      expect(toggle.textContent?.replace(/\s+/g, ' ').trim()).toBe('Thought 0.9 s 09:41 AM');
      expect(toggle.getAttribute('aria-label')).toBe('Thought, 0.9 s, 09:41 AM, on Dec 6, 2026');
    });

    it('a thought without text is a plain row with the same end', async () => {
      await show([
        answer('msg_a', {
          parts: [{ kind: 'reasoning', text: '', state: 'done', at: AT, duration: 800 }],
        }),
      ]);
      const row = byID('chat.reasoning-row')[0] as HTMLElement;
      expect(copyable(row)).toBe('Thought 0.8 s 09:41 AM');
      expect(byID('chat.time-spoken')[0]?.textContent).toBe('at 09:41 AM');
    });

    it('the spoken time of another day has its date, in English and German; today it has none', async () => {
      await show([user('msg_u', AT)]);
      expect(byID('chat.time-spoken')[0]?.textContent).toBe('at 09:41 AM');
      stop?.();
      root.replaceChildren();
      vi.setSystemTime(AT + 2 * 86_400_000);
      await show([user('msg_u', AT)]);
      expect(byID('chat.time-spoken')[0]?.textContent).toBe('on Dec 6, 2026 at 09:41 AM');
      expect(byID('chat.time-text')[0]?.textContent).toBe('09:41 AM');
      stop?.();
      root.replaceChildren();
      await show([user('msg_u', AT)], { language: 'de' });
      expect(byID('chat.time-spoken')[0]?.textContent).toBe('am 06.12.2026 um 09:41 Uhr');
      expect(byID('chat.time-text')[0]?.textContent).toBe('09:41');
    });

    it('a text has no time or duration of its own, saved with one or not', async () => {
      await show([
        user('msg_u', AT),
        answer('msg_a', {
          step: { created: AT + 60_000 },
          parts: [text('Hello', { at: AT + 120_000, duration: 4000 }), text('Saved text')],
        }),
      ]);
      const texts = byID('chat.text-part');
      expect(texts).toHaveLength(2);
      for (const part of texts) {
        expect(part.querySelector('[data-oc-id="chat.time"]')).toBeNull();
        expect(part.querySelector('[data-oc-id="chat.step-duration"]')).toBeNull();
      }
      // The user message only; the answer has no known end, so no status row.
      expect(byID('chat.time')).toHaveLength(1);
      expect(copyable(root)).not.toMatch(/\bat \d\d:\d\d/);
    });

    it('copying an answer copies what is visible: no screen-reader text of the times', async () => {
      await show([
        user('msg_u', AT),
        answer('msg_a', {
          step: { model: 'm', created: AT, completed: AT + 67_000, tokens: TOKENS },
          parts: [
            { kind: 'reasoning', text: 'Look.', state: 'done', at: AT, duration: 800 },
            {
              kind: 'tool',
              id: 'call_1',
              name: 'read',
              status: 'completed',
              icon: 'file',
              target: 'a.ts',
              input: '{}',
              duration: 120,
              at: AT,
            },
            text('Hello'),
          ],
        }),
      ]);
      const article = root.querySelectorAll('article')[1];
      if (!article) throw new Error('no answer');
      const copied = copyable(article);
      expect(copied).toContain('Done 1 min 7 s');

      // "09:41 AMat 09:41 AM" was the sound of the time twice.
      expect(copied).not.toMatch(/\bat \d/);
      expect(copied.match(/09:41 AM/g)).toHaveLength(2);
      expect(copied).toContain('09:42 AM');
      for (const stamp of byID('chat.time')) expect(copyable(stamp)).toMatch(/^09:4[12] AM$/);
      // The hidden text is there for a screen reader, and `user-select: none` keeps it out of a copy.
      expect(byID('chat.time-spoken').length).toBeGreaterThan(0);
      const css = readFileSync(
        join(import.meta.dirname, '..', '..', 'src', 'webview', 'styles', 'metrics.css'),
        'utf8',
      );
      expect(css).toMatch(/\.oc-time-spoken\s*\{[^}]*user-select:\s*none/);
      // The hidden headings "You" and "OpenCode" likewise (Chromium: chat.spec.ts).
      for (const heading of byID('chat.message-heading')) {
        expect(heading.classList.contains('oc-message-heading')).toBe(true);
      }
      expect(byID('chat.message-heading').length).toBeGreaterThan(0);
      const message = readFileSync(
        join(import.meta.dirname, '..', '..', 'src', 'webview', 'styles', 'message.css'),
        'utf8',
      );
      expect(message).toMatch(/\.oc-message-heading\s*\{[^}]*user-select:\s*none/);
    });
  });

  describe('the status row of an answer (SPEC-CHAT-15)', () => {
    const first = (extra: Partial<ViewMessage> = {}) =>
      answer('msg_a', {
        step: {
          model: 'mistral-large',
          created: AT,
          firstToken: AT + 1200,
          completed: AT + 9800,
          tokens: TOKENS,
          cost: 0.004,
        },
        ...extra,
      });
    /** What the row shows, ⓘ written as "ⓘ" (an icon has no text). */
    const rowText = () => {
      const row = byID('chat.answer-status')[0]?.cloneNode(true) as HTMLElement | undefined;
      row?.querySelector('[data-oc-id="chat.metrics-toggle"]')?.replaceChildren('ⓘ');
      row?.querySelectorAll('.oc-time-spoken').forEach((spoken) => spoken.remove());
      return row?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    };

    it('ends the answer with "Done · 9.8 s · ⓘ · 09:41 AM", the time last, and opens the figures as a panel (AC-1)', async () => {
      await show([user('msg_u', AT), first()]);
      const toggle = byID('chat.metrics-toggle')[0] as HTMLElement;
      expect(rowText()).toBe('Done 9.8 s ⓘ 09:41 AM');
      expect(
        Array.from(
          byID('chat.answer-status')[0]?.querySelectorAll('[data-oc-id="chat.row-meta"] > *') ?? [],
        )
          .map((node) => node.getAttribute('data-oc-id'))
          .filter((id) => id !== null),
      ).toEqual([
        'chat.answer-status-text',
        'chat.step-duration',
        'chat.metrics-toggle',
        'chat.time',
      ]);
      expect(byID('chat.answer-status')[0]?.getAttribute('data-oc-state')).toBe('done');
      // A copy of the row has the words and the time once, no "at 09:41 AM" and no "·".
      expect(copyable(byID('chat.answer-status')[0] as Element)).not.toMatch(/\bat \d\d:\d\d|·/);
      expect(toggle.tagName).toBe('BUTTON');
      expect(toggle.getAttribute('aria-label')).toBe('Answer metrics');
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(byID('chat.metrics-details')).toHaveLength(0);
      await click(toggle);
      expect(posted).toEqual([
        {
          type: 'command',
          command: 'opencode.chat.toggleBlock',
          sessionID: 'ses_a',
          block: 'msg_a/metrics/0',
        },
      ]);
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(toggle.getAttribute('aria-controls')).toBe(byID('chat.metrics-details')[0]?.id);
      const labels = byID('chat.metrics-label').map((node) => node.textContent);
      expect(labels).toEqual([
        'Model',
        'Input tokens',
        'Output tokens',
        'Reasoning tokens',
        'Cache read tokens',
        'Cache write tokens',
        'Cost',
        'Time to first output',
        'Total response time',
      ]);
      expect(byID('chat.metrics-value').map((node) => node.textContent)).toEqual([
        'mistral-large',
        '2,100',
        '380',
        '0',
        '0',
        '0',
        '$0.004',
        '1.2 s',
        '9.8 s',
      ]);
      expect(byID('chat.metrics-steps')[0]?.textContent).toBe('1 answer step');
      await click(toggle);
      expect(byID('chat.metrics-details')).toHaveLength(0);
    });

    it('the German row reads in German, with decimal commas, and the time in 24 hours', async () => {
      await show([user('msg_u', AT), first()], { language: 'de' });
      expect(rowText()).toBe(`${DE['Done'] ?? ''} 9,8 s ⓘ 09:41`);
    });

    // SPEC-CHAT-15 AC-2
    it('n: 50 steps, a switch of the model and the sums in one row under the last step', async () => {
      const steps = Array.from({ length: 50 }, (_, index) =>
        answer(`s${String(index)}`, {
          step: {
            model: index < 25 ? 'small' : 'large',
            created: AT + index,
            tokens: { ...TOKENS, input: 1_000_000_000 },
            cost: 1,
            completed: AT + 60_000 + index,
          },
        }),
      );
      await show([user('msg_u', AT), ...steps]);
      expect(byID('chat.metrics')).toHaveLength(1);
      expect(rowText()).toBe('Done 1 min 0 s ⓘ 09:42 AM');
      await click(byID('chat.metrics-toggle')[0] as HTMLElement);
      expect(byID('chat.metrics-label')[0]?.textContent).toBe('Models');
      expect(byID('chat.metrics-steps')[0]?.textContent).toBe('50 answer steps');
      expect(byID('chat.metrics-value')[0]?.textContent).toBe('small, large');
      expect(byID('chat.metrics-value')[1]?.textContent).toBe('50,000,000,000');
      expect(byID('chat.metrics-value')[6]?.textContent).toBe('$50.00');
    });

    it('the same model ID of two providers reads with its provider, only those (#191)', async () => {
      const steps = (models: [string, string?][]) =>
        models.map(([model, provider], index) =>
          answer(`s${String(index)}`, {
            step: {
              model,
              ...(provider ? { provider } : {}),
              created: AT + index,
              tokens: TOKENS,
              completed: AT + 1000 + index,
            },
          }),
        );
      const value = async (models: [string, string?][]) => {
        await show([user('msg_u', AT), ...steps(models)]);
        await click(byID('chat.metrics-toggle')[0] as HTMLElement);
        return {
          label: byID('chat.metrics-label')[0]?.textContent,
          value: byID('chat.metrics-value')[0]?.textContent,
        };
      };
      expect(
        await value([
          ['gpt-5', 'openai'],
          ['gpt-5', 'azure'],
        ]),
      ).toEqual({ label: 'Models', value: 'gpt-5 (openai), gpt-5 (azure)' });
      expect(await value([['gpt-5', 'openai']])).toEqual({ label: 'Model', value: 'gpt-5' });
      expect(
        await value([
          ['gpt-5', 'openai'],
          ['gpt-5', 'azure'],
          ['o4', 'openai'],
        ]),
      ).toEqual({ label: 'Models', value: 'gpt-5 (openai), gpt-5 (azure), o4' });
    });

    // SPEC-CHAT-15 AC-5
    it('a duration of 1 min 7 s and one of over an hour read in the one format', async () => {
      await show([
        user('msg_u', AT),
        answer('msg_a', { step: { created: AT, completed: AT + 67_000 } }),
        user('msg_u2', AT + 100_000),
        answer('msg_b', { step: { created: AT + 100_000, completed: AT + 100_000 + 3_780_000 } }),
      ]);
      const durations = byID('chat.step-duration').map((node) => node.textContent);
      expect(durations).toEqual(['1 min 7 s', '1 h 3 min']);
    });

    it('the cost shows only when above 0: a free model and an unknown cost have no Cost row', async () => {
      await show([user('msg_u', AT), first({ step: { model: 'free', tokens: TOKENS, cost: 0 } })]);
      await click(byID('chat.metrics-toggle')[0] as HTMLElement);
      expect(byID('chat.metrics-label').map((node) => node.textContent)).not.toContain('Cost');
      expect(byID('chat.metrics-label').map((node) => node.textContent)).toContain('Input tokens');
      await patch([first({ step: { model: 'free', tokens: TOKENS } })]);
      expect(byID('chat.metrics-label').map((node) => node.textContent)).not.toContain('Cost');
      await patch([first({ step: { model: 'paid', tokens: TOKENS, cost: 0.0001 } })]);
      expect(byID('chat.metrics-label').map((node) => node.textContent)).toContain('Cost');
      // A step that knows nothing has no row at all.
      await patch([first({ step: {} })]);
      expect(byID('chat.metrics')).toHaveLength(0);
    });

    it('a step without times: the row has the status and ⓘ, no duration, no time', async () => {
      await show([user('msg_u', AT), first({ step: { model: 'm', tokens: TOKENS } })]);
      expect(rowText()).toBe('Done ⓘ');
      expect(byID('chat.metrics-toggle')).toHaveLength(1);
      expect(byID('chat.step-duration')).toHaveLength(0);
      expect(byID('chat.time')).toHaveLength(1 /* the user message */);
    });

    it('without the user message (an older page not loaded) the row has the time and no duration', async () => {
      await show([first()]);
      expect(rowText()).toBe('Done ⓘ 09:41 AM');
    });

    it('failed, cancelled and incomplete answers say so in the row', async () => {
      await show([
        user('msg_u', AT),
        first({ error: { cause: 'Network failure', message: 'x', type: 'provider.transport' } }),
      ]);
      expect(rowText()).toBe('Failed 9.8 s ⓘ 09:41 AM');
      expect(byID('chat.answer-status')[0]?.getAttribute('data-oc-state')).toBe('failed');
      // Cancelled: the user stopped it (as the note below the answer and a subagent row say);
      // Interrupted: the server ended it.
      await patch([first({ cancelled: true })]);
      expect(rowText()).toBe('Cancelled 9.8 s ⓘ 09:41 AM');
      expect(byID('chat.answer-status')[0]?.getAttribute('data-oc-state')).toBe('cancelled');
      expect(byID('chat.cancelled-note')[0]?.textContent).toBe('Cancelled');
      await patch([first({ incomplete: true })]);
      expect(rowText()).toBe('Interrupted 9.8 s ⓘ 09:41 AM');
      expect(byID('chat.answer-status')[0]?.getAttribute('data-oc-state')).toBe('interrupted');
    });

    it('an answer that still runs has no row, so no ⓘ; it appears when the session is idle', async () => {
      await show([user('msg_u', AT), first()], { session: session(undefined, true) });
      expect(byID('chat.metrics')).toHaveLength(0);
      expect(byID('chat.metrics-toggle')).toHaveLength(0);
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: session(undefined),
      });
      expect(byID('chat.metrics')).toHaveLength(1);
      expect(byID('chat.metrics-toggle')).toHaveLength(1);
    });

    it('a step that still streams has no row, an earlier answer keeps its own', async () => {
      await show(
        [
          user('msg_u', AT),
          first(),
          user('msg_u2', AT + 20_000),
          answer('msg_b', { streaming: true, step: { created: AT + 20_000 } }),
        ],
        { session: session(undefined, true) },
      );
      expect(byID('chat.metrics')).toHaveLength(1);
      expect(byID('chat.metrics')[0]?.closest('article')?.getAttribute('data-message-id')).toBe(
        'msg_a',
      );
    });

    it('0: no answer yet, a lone user message has no row', async () => {
      await show([user('msg_u', AT)]);
      expect(byID('chat.metrics')).toHaveLength(0);
    });
  });

  describe('the usage indicator (SPEC-CHAT-14)', () => {
    const usage = (extra: Partial<ViewUsage> = {}): ViewUsage => ({
      tokens: { input: 10_000, output: 2000, reasoning: 600, cacheRead: 0, cacheWrite: 0 },
      cost: 0.0116,
      context: { used: 34_000, limit: 100_000 },
      ...extra,
    });

    it('shows tokens, cost and the context fill in the status slot of the toolbar (AC-3)', async () => {
      await show([], { session: session(usage()) });
      const indicator = screen.getByRole('group', { name: 'Session usage' });
      expect(indicator.textContent).toContain('12.6k tokens · $0.0116 · context 34 %');
      expect(indicator.getAttribute('title')).toContain('Input tokens: 10,000');
      expect(indicator.getAttribute('title')).toContain('Cost: $0.0116');
      expect(byID('chat.usage-detail')[0]?.textContent).toContain('Output tokens: 2,000');
      // The narrow toolbar keeps the fill only: the other parts carry the class that hides them.
      const hidden = Array.from(indicator.querySelectorAll('.oc-usage-extra')).map(
        (node) => node.textContent,
      );
      expect(hidden).toEqual(expect.arrayContaining(['12.6k tokens', '$0.0116']));
      expect(byID('chat.usage-context-value')[0]?.closest('.oc-usage-extra')).toBeNull();
    });

    it('context limit unknown: says so, and the narrow toolbar keeps the tokens', async () => {
      await show([], { session: session(usage({ context: { used: 34_000 } })) });
      const indicator = screen.getByRole('group', { name: 'Session usage' });
      expect(indicator.textContent).toContain('12.6k tokens · $0.0116 · context n/a');
      expect(byID('chat.usage-tokens')[0]?.classList.contains('oc-usage-extra')).toBe(false);
    });

    it('cost 0 is not drawn, 10⁹ tokens read 1B, and a fill above 999 % is capped (issue 202)', async () => {
      await show([], {
        session: session(
          usage({
            cost: 0,
            tokens: { input: 1_000_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
            context: { used: 2_000_000, limit: 100 },
          }),
        ),
      });
      const text = screen.getByRole('group', { name: 'Session usage' }).textContent;
      expect(text).toContain('1B tokens · context >999 %');
      expect(text).not.toContain('1B tokens · $0.00');
      // No cost and no separator before it on screen; the tooltip and the hidden detail still say it.
      expect(byID('chat.usage-cost')).toHaveLength(0);
      expect(byID('chat.usage-separator')).toHaveLength(1);
      expect(screen.getByRole('group', { name: 'Session usage' }).getAttribute('title')).toContain(
        'Cost: $0.00',
      );
      expect(byID('chat.usage-detail')[0]?.textContent).toContain('Cost: $0.00');
    });

    it('a tiny cost reads <$0.0001, a large one $1,234.50: both are drawn (issue 202)', async () => {
      await show([], { session: session(usage({ cost: 0.000001 })) });
      expect(byID('chat.usage-cost')[0]?.textContent).toBe('<$0.0001');
      await host({
        type: 'patch',
        protocol: PROTOCOL,
        session: session(usage({ cost: 1234.5 })),
      });
      expect(byID('chat.usage-cost')[0]?.textContent).toBe('$1,234.50');
    });

    it('no cost and no context: the tokens alone (issue 202)', async () => {
      await show([], {
        session: session({
          tokens: { input: 5, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
          cost: 0,
        }),
      });
      expect(screen.getByRole('group', { name: 'Session usage' }).textContent).toMatch(
        /^5 tokens(?! ·)/,
      );
      expect(byID('chat.usage-separator')).toHaveLength(0);
    });

    it('says its figures once: the hidden detail is content, the group has no description of it', async () => {
      await show([], { session: session(usage()) });
      const indicator = screen.getByRole('group', { name: 'Session usage' });
      expect(indicator.hasAttribute('aria-describedby')).toBe(false);
      expect(byID('chat.usage-detail')).toHaveLength(1);
      expect(byID('chat.usage-detail')[0]?.hasAttribute('id')).toBe(false);
      expect(indicator.contains(byID('chat.usage-detail')[0] ?? null)).toBe(true);
    });

    // SPEC-CHAT-14 AC-3
    it('no usage before the first answer: the slot is empty', async () => {
      await show([]);
      expect(byID('chat.usage')).toHaveLength(0);
    });

    it('the German indicator reads "Kontext" and "Tokens"', async () => {
      await show([], { language: 'de', session: session(usage()) });
      const indicator = screen.getByRole('group', { name: 'Nutzung der Sitzung' });
      expect(indicator.textContent).toContain('34 %');
      expect(indicator.textContent).toContain('0,0116\u00a0$');
    });

    describe('the tree total and its split (#302)', () => {
      const part = (input: number, cost: number): ViewUsagePart => ({
        tokens: { input, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        cost,
      });
      /** A tree of `count` subagents: 1,000 tokens and $1 of the session, 100 and $0.5 of each. */
      const tree = (count: number, extra: Partial<ViewUsage> = {}): ViewUsage => ({
        tokens: part(1000 + 100 * count, 1 + 0.5 * count).tokens,
        cost: 1 + 0.5 * count,
        split: {
          own: part(1000, 1),
          subagents: { count, ...part(100 * count, 0.5 * count) },
        },
        ...extra,
      });
      const titleOf = (name = 'Session usage') =>
        screen.getByRole('group', { name }).getAttribute('title') ?? '';

      it('the visible text is the tree total; the hover and the hidden text split it', async () => {
        await show([], {
          session: session(tree(3, { context: { used: 34_000, limit: 100_000 } })),
        });
        const indicator = screen.getByRole('group', { name: 'Session usage' });
        expect(indicator.textContent).toContain('1.3k tokens \u00b7 $2.50 \u00b7 context 34 %');
        const lines = titleOf().split('\n');
        // The breakdown is the total, so no "This session" heading above it.
        expect(lines[0]).toBe('Input tokens: 1,300');
        expect(lines).toContain('Cost: $2.50');
        expect(lines).toContain('This session: 1,000 tokens \u00b7 $1.00');
        expect(lines).toContain('Subagents (3): 300 tokens \u00b7 $1.50');
        // The fill is the session's own and stays last.
        expect(lines.at(-1)).toBe('context 34,000 of 100,000 tokens');
        expect(byID('chat.usage-detail')[0]?.textContent).toContain(
          'This session: 1,000 tokens \u00b7 $1.00, Subagents (3): 300 tokens \u00b7 $1.50',
        );
      });

      it.each([1, 5, 50, 1000])('%i subagents: their count and their part', async (count) => {
        await show([], { session: session(tree(count)) });
        const number = new Intl.NumberFormat('en');
        expect(titleOf()).toContain(
          `Subagents (${number.format(count)}): ${number.format(100 * count)} tokens`,
        );
      });

      it('0 subagents: no "Subagents" line, the heading "This session" as before', async () => {
        await show([], { session: session(usage()) });
        expect(titleOf().split('\n')[0]).toBe('This session');
        expect(titleOf()).not.toContain('Subagents');
        expect(byID('chat.usage-detail')[0]?.textContent).not.toContain('Subagents');
      });

      it('a host that sends no string for the split shows the total without it', async () => {
        const without = strings();
        if (without.metrics) delete without.metrics.subagents;
        await show([], { session: session(tree(2)), strings: without });
        expect(titleOf()).not.toContain('Subagents');
        expect(titleOf()).toContain('Input tokens: 1,200');
      });

      it('10\u2079 tokens in the tree and a subagent without cost keep their figures', async () => {
        await show([], {
          session: session({
            tokens: part(3_000_000_000, 0).tokens,
            cost: 0,
            split: {
              own: part(1_000_000_000, 0),
              subagents: { count: 2, ...part(2_000_000_000, 0) },
            },
          }),
        });
        const indicator = screen.getByRole('group', { name: 'Session usage' });
        expect(indicator.textContent).toMatch(/^3B tokens(?! \u00b7)/);
        expect(titleOf()).toContain('Subagents (2): 2,000,000,000 tokens \u00b7 $0.00');
      });

      it('the German tooltip says "Diese Sitzung" and "Subagenten (n)"', async () => {
        await show([], { language: 'de', session: session(tree(3)) });
        const title = titleOf('Nutzung der Sitzung');
        expect(title).toContain('Diese Sitzung: 1.000 Tokens \u00b7 1,00\u00a0$');
        expect(title).toContain('Subagenten (3): 300 Tokens \u00b7 1,50\u00a0$');
      });

      it('the narrow layout is unchanged: the same parts carry the class that hides them', async () => {
        await show([], {
          session: session(tree(3, { context: { used: 34_000, limit: 100_000 } })),
        });
        const indicator = screen.getByRole('group', { name: 'Session usage' });
        const hidden = Array.from(indicator.querySelectorAll('.oc-usage-extra')).map(
          (node) => node.textContent,
        );
        expect(hidden).toEqual(expect.arrayContaining(['1.3k tokens', '$2.50']));
        expect(byID('chat.usage-context-value')[0]?.closest('.oc-usage-extra')).toBeNull();
      });
    });
  });

  describe('live updates (SPEC-CHAT-15)', () => {
    // SPEC-CHAT-15 AC-4
    it('500 messages: a step that changes renders its message and no other', async () => {
      const messages: ViewMessage[] = [];
      for (let turn = 0; turn < 250; turn++) {
        messages.push(user(`u${String(turn)}`, AT + turn * 100_000));
        messages.push(
          answer(`a${String(turn)}`, {
            step: {
              model: 'm',
              created: AT + turn * 100_000,
              completed: AT + turn * 100_000 + 500,
              tokens: TOKENS,
            },
          }),
        );
      }
      await show(messages);
      expect(byID('chat.metrics').length).toBeGreaterThan(0);
      const renders = vi.spyOn(MessageView.prototype, 'render');
      // The footers are compared by their figures with `JSON.stringify`: only the answer that changed.
      const stringified = vi.spyOn(JSON, 'stringify');
      try {
        renders.mockClear();
        // The newest step gets more tokens: its footer changes, no other message does.
        const last = messages.at(-1);
        if (!last) throw new Error('no message');
        await patch([{ ...last, step: { ...last.step, tokens: { ...TOKENS, input: 5000 } } }]);
        // The usage of the session changes with it, as it does on every step.
        await host({
          type: 'patch',
          protocol: PROTOCOL,
          session: session({ tokens: TOKENS, cost: 1 }),
        });
        const rendered = renders.mock.contexts.map(
          (view) => (view as MessageView).props.message.id,
        );
        expect(new Set(rendered)).toEqual(new Set(['a249']));
        // Of the 250 answers one was computed again: its old and its new footer were compared, no other.
        const compared = stringified.mock.calls.filter(
          ([value]) =>
            typeof value === 'object' && value !== null && 'models' in value && 'steps' in value,
        );
        expect(compared.length).toBeLessThanOrEqual(2);
      } finally {
        renders.mockRestore();
        stringified.mockRestore();
      }
    });
  });
});
