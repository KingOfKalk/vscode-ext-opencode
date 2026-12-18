// @vitest-environment jsdom
// SPEC-PLAT-03, NFR-UX-01.2 and .3, issue #429: what a screen reader hears. The assertive region
// says a new permission request, a new form and a new held change at once, in a main session and
// in a subagent's own chat editor, with 0, 1, 3, 4 and 1,000 requests; it says nothing for what
// was pending when the editor opened, for a card that stays, or for a card that goes. The polite
// region says an answer once, with a screen reader the text of the answer once, and nothing for
// the streaming deltas, 0, 1 and 1,000 of them, nor for a history of 1,000 messages that opens.
import { act } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HostMessage,
  InitMessage,
  ViewMessage,
  ViewPending,
  ViewSession,
} from '../../src/chat/protocol';
import { PROTOCOL } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';

const strings = chatStrings((key, ...args) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
);

const WORKING = {
  status: 'working',
  statusText: 'Working',
  icon: 'sync~spin',
  busy: true,
} as const;
const WAITING = {
  status: 'waiting-permission',
  statusText: 'Waiting for permission',
  icon: 'shield',
  busy: true,
} as const;

const base = (extra: Partial<ViewSession> = {}): ViewSession => ({
  id: 'ses_a',
  title: 'Session',
  status: 'idle',
  statusText: 'Idle',
  icon: 'circle-outline',
  presence: 'known',
  ...extra,
});

const permission = (n: number, extra: Partial<ViewPending> = {}): ViewPending => ({
  id: `per_${String(n)}`,
  kind: 'permission',
  text: `shell npm run task-${String(n)}`,
  action: 'shell',
  targets: [`npm run task-${String(n)}`],
  ...extra,
});

const form = (n: number, extra: Partial<ViewPending> = {}): ViewPending => ({
  id: `frm_${String(n)}`,
  kind: 'question',
  text: `Deploy settings ${String(n)}`,
  fields: [{ type: 'string', key: 'name', title: 'Release name' }],
  ...extra,
});

const held = (n: number, extra: Partial<ViewPending> = {}): ViewPending => ({
  id: `per_h${String(n)}`,
  kind: 'review',
  text: `apply_patch src/file-${String(n)}.ts`,
  action: 'apply_patch',
  review: {
    tool: 'apply_patch',
    files: [{ path: `src/file-${String(n)}.ts`, kind: 'modified', added: 1, removed: 1 }],
  },
  ...extra,
});

/** The kinds of card the assertive region announces: how to make the n-th, and what it says. */
const KINDS: {
  kind: string;
  make: (n: number, extra?: Partial<ViewPending>) => ViewPending;
  said: (n: number, from?: string) => string;
}[] = [
  {
    kind: 'a permission request',
    make: permission,
    said: (n, from) =>
      `Permission needed: shell npm run task-${String(n)}${from ? `, from subagent ${from}` : ''}`,
  },
  {
    kind: 'a form',
    make: form,
    said: (n, from) =>
      `Question waiting: Deploy settings ${String(n)}${from ? `, from subagent ${from}` : ''}`,
  },
  {
    kind: 'a held change',
    make: held,
    said: (n, from) =>
      `Review needed: apply_patch src/file-${String(n)}.ts${from ? `, from subagent ${from}` : ''}`,
  },
];

/** The two kinds of chat editor that show cards: a main session's and a subagent's own. */
const EDITORS: { editor: string; session: Partial<ViewSession> }[] = [
  { editor: "a main session's chat editor", session: {} },
  {
    editor: "a subagent's own chat editor",
    session: { parent: { agent: 'explore', chain: ['explore'] } },
  },
];

describe('announcements (SPEC-PLAT-03)', () => {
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
  const open = async (session: ViewSession, messages: ViewMessage[] = []) => {
    stop = start(api, root);
    const init: InitMessage = {
      type: 'init',
      protocol: PROTOCOL,
      sessionID: session.id,
      language: 'en',
      strings,
      theme: 'dark',
      session,
      connection: { state: 'connected', text: '', retry: false },
      history: { older: false, loadingOlder: false },
      messages,
    };
    await host(init);
  };
  const patch = (session: ViewSession, extra: Partial<HostMessage> = {}) =>
    host({ type: 'patch', protocol: PROTOCOL, session, ...extra } as HostMessage);
  const byId = (id: string) => [...root.querySelectorAll<HTMLElement>(`[data-oc-id="${id}"]`)];
  const assertive = () => root.querySelector('[aria-live="assertive"]');
  /** The announcements of the assertive region: one element each, the text it says. */
  const urgent = () => byId('chat.pending-announcement');
  const polite = () => root.querySelector('[aria-live="polite"]');

  beforeEach(() => {
    vi.useFakeTimers();
    root = document.createElement('div');
    document.body.append(root);
    document.body.classList.remove('vscode-using-screen-reader');
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    root.remove();
    document.body.classList.remove('vscode-using-screen-reader');
    vi.useRealTimers();
  });

  describe('the assertive region: a new request, form or held change', () => {
    for (const { editor, session } of EDITORS) {
      for (const { kind, make, said } of KINDS) {
        describe(`${kind} in ${editor}`, () => {
          const waiting = (...pending: ViewPending[]) =>
            base({ ...session, ...(pending.length > 0 ? WAITING : WORKING), pending });

          it('0: nothing pending, nothing said; what was pending when the editor opened is not new', async () => {
            await open(waiting());
            expect(assertive()?.textContent).toBe('');
            expect(urgent()).toHaveLength(0);
            stop?.();
            root.replaceChildren();
            await open(waiting(make(1)));
            expect(assertive()?.textContent).toBe('');
            expect(urgent()).toHaveLength(0);
          });

          it('1: a new one is said at once, as its name; the card staying or going says nothing more', async () => {
            await open(waiting());
            await patch(waiting(make(1)));
            expect(assertive()?.textContent).toBe(said(1));
            const first = urgent();
            expect(first).toHaveLength(1);
            // The same card again, with other fields of the session: nothing new.
            await patch(waiting(make(1)));
            expect(urgent()).toEqual(first);
            // It is answered: nothing is said for what goes.
            await patch(waiting());
            expect(urgent()).toEqual(first);
            expect(assertive()?.textContent).toBe(said(1));
            // The region is assertive and atomic, and not the polite one.
            expect(assertive()?.getAttribute('aria-atomic')).toBe('true');
            expect(polite()?.textContent).toBe('');
          });

          it('3 in a row: each by its name, one announcement; 4: how many wait', async () => {
            await open(waiting());
            await patch(waiting(make(1), make(2), make(3)));
            expect(assertive()?.textContent).toBe([said(1), said(2), said(3)].join('. '));
            expect(urgent()).toHaveLength(1);
            await patch(waiting());
            await patch(waiting(make(1), make(2), make(3), make(4)));
            expect(assertive()?.textContent).toBe('4 requests are waiting');
          });

          it('1,000: a new one among 999 that wait is said alone', async () => {
            const many = Array.from({ length: 999 }, (_, index) => make(index + 1));
            await open(waiting(...many));
            expect(assertive()?.textContent).toBe('');
            await patch(waiting(...many, make(1000)));
            expect(assertive()?.textContent).toBe(said(1000));
          });

          it('from a subagent: the name says who asks', async () => {
            await open(waiting());
            await patch(waiting(make(1, { subagent: 'explore' })));
            expect(assertive()?.textContent).toBe(said(1, 'explore'));
          });
        });
      }
    }

    it('a card of 1,000 requests: said once with its count, not once per request', async () => {
      const ids = Array.from({ length: 999 }, (_, index) => `per_${String(index + 2)}`);
      await open(base({ ...WORKING, pending: [] }));
      await patch(
        base({
          ...WAITING,
          pending: [
            permission(1, {
              key: 'card-read',
              action: 'read',
              text: 'read f1.ts',
              group: ids,
            }),
          ],
        }),
      );
      expect(assertive()?.textContent).toBe('Permission needed: 1000 requests: read');
      expect(urgent()).toHaveLength(1);
    });
  });

  describe('the polite region: the answer once, never the deltas', () => {
    const assistant = (text: string, extra: Partial<ViewMessage> = {}): ViewMessage => ({
      id: 'msg_2',
      role: 'assistant',
      parts: [{ kind: 'text', text, state: 'done' }],
      ...extra,
    });
    const user: ViewMessage = { id: 'msg_1', role: 'user', text: 'Go' };
    const said = () => byId('chat.announcement').map((element) => element.textContent);

    it('0: an answer without text says it finished, also with a screen reader', async () => {
      document.body.classList.add('vscode-using-screen-reader');
      await open(base(), [user]);
      await patch(base(WORKING));
      expect(said()).toEqual(['OpenCode is answering']);
      await patch(base());
      expect(said()).toEqual(['Answer finished']);
    });

    it('1: the finished answer is read once, and the session going idle says nothing more', async () => {
      document.body.classList.add('vscode-using-screen-reader');
      await open(base(), [user]);
      await patch(base(WORKING));
      await patch(base(WORKING), {
        messages: [assistant('All **done**.')],
        order: ['msg_1', 'msg_2'],
      });
      expect(said()).toEqual(['OpenCode is answering']);
      await patch(base());
      expect(said()).toEqual(['Answer finished. All done.']);
      await patch(base({ title: 'Renamed' }));
      expect(said()).toEqual(['Answer finished. All done.']);
    });

    it('1,000 deltas: nothing is said for any of them, with and without a screen reader', async () => {
      for (const reader of [false, true]) {
        document.body.classList.toggle('vscode-using-screen-reader', reader);
        await open(base(), [user]);
        await patch(base(WORKING));
        const before = byId('chat.announcement');
        expect(before.map((element) => element.textContent)).toEqual(['OpenCode is answering']);
        let text = '';
        for (let delta = 0; delta < 1000; delta++) {
          text += `word${String(delta)} `;
          await patch(base(WORKING), {
            messages: [
              assistant(text, {
                streaming: true,
                parts: [{ kind: 'text', text, state: 'streaming' }],
              }),
            ],
            order: ['msg_1', 'msg_2'],
          });
        }
        // Not one more announcement, and the region is not "live" for the history's text.
        expect(byId('chat.announcement')).toHaveLength(1);
        expect(byId('chat.announcement')[0]).toBe(before[0]);
        expect(root.querySelector('[data-oc-id="chat.history"]')?.getAttribute('aria-live')).toBe(
          'off',
        );
        await patch(base());
        // One announcement again, a new element, so that it is read; with a screen reader it holds
        // the answer text, once.
        expect(said()).toHaveLength(1);
        expect(byId('chat.announcement')[0]).not.toBe(before[0]);
        expect(said()[0]?.startsWith('Answer finished')).toBe(true);
        // With a screen reader the answer text follows once; without, only the summary.
        expect(said()[0]?.includes('word999')).toBe(reader);
        stop?.();
        stop = undefined;
        root.replaceChildren();
      }
    });

    it('1,000 messages open without a word: a restored editor announces nothing', async () => {
      const messages: ViewMessage[] = Array.from({ length: 1000 }, (_, index) =>
        index % 2 === 0
          ? { id: `msg_${String(index)}`, role: 'user', text: `Question ${String(index)}` }
          : assistant(`Answer ${String(index)}`, { id: `msg_${String(index)}` }),
      );
      await open(base(), messages);
      expect(said()).toEqual([]);
      expect(urgent()).toHaveLength(0);
    });

    it('a failed and a stopped answer are said once each', async () => {
      await open(base(), [user]);
      await patch(base(WORKING));
      await patch(base({ status: 'error', statusText: 'Failed', icon: 'error' }));
      expect(said().at(-1)).toBe('The answer failed');
      await patch(base(WORKING));
      await patch(base({ status: 'cancelled', statusText: 'Cancelled', icon: 'circle-slash' }));
      expect(said().at(-1)).toBe('The answer was stopped');
    });
  });
});
