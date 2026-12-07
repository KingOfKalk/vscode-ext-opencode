// @vitest-environment jsdom
// SPEC-PERM-09 (#177): the session grants button of the input toolbar, in the app. Hidden at 0 and
// without the host's count or strings; "1 session grant", "N session grants" and "999+" for a very
// large count; a click runs `opencode.approvals.show` for the chat's session; a new count from the
// host changes or removes it without a new button.
import { act, fireEvent, screen } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChatStrings, HostMessage, InitMessage, ViewSession } from '../../src/chat/protocol';
import { PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';
import { grantsText, MAX_GRANTS_SHOWN } from '../../src/webview/grants';

const strings = chatStrings((key, ...args) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
);

const view = (extra: Partial<ViewSession> = {}): ViewSession => ({
  id: 'ses_a',
  title: 'Grants',
  status: 'idle',
  statusText: 'Idle',
  icon: 'circle-outline',
  presence: 'known',
  approval: 'asConfigured',
  ...extra,
});

const init = (session: ViewSession, texts: ChatStrings = strings): InitMessage => ({
  type: 'init',
  protocol: PROTOCOL,
  sessionID: 'ses_a',
  language: 'en',
  strings: texts,
  theme: 'dark',
  session,
  connection: { state: 'connected', text: '', retry: false },
  history: { older: false, loadingOlder: false },
  messages: [],
});

describe('the session grants button (SPEC-PERM-09, #177)', () => {
  let root: HTMLElement;
  let stop: (() => void) | undefined;
  let posted: unknown[];
  const api = {
    postMessage: (message: unknown) => posted.push(message),
    getState: () => undefined,
    setState: () => undefined,
  };
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  const open = async (session: ViewSession, texts?: ChatStrings) => {
    stop = start(api, root);
    await host(init(session, texts));
  };
  const button = () => root.querySelector<HTMLElement>('[data-oc-id="chat.grants-button"]');
  const controls = () =>
    [...(root.querySelector('[data-oc-id="chat.input-controls"]')?.children ?? [])].map((each) =>
      each.getAttribute('data-oc-id'),
    );

  beforeEach(() => {
    posted = [];
    root = document.createElement('div');
    document.body.append(root);
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    root.remove();
  });

  it('is hidden at 0, with no count, and with a count that is none', async () => {
    await open(view());
    expect(button()).toBeNull();
    // The `+` of the context chips (#168) comes first in the toolbar.
    expect(controls()).toEqual(['chat.context-add', 'chat.approval']);
    for (const grants of [0, -1, 1.5, Number.NaN]) {
      await host({ type: 'patch', protocol: PROTOCOL, session: view({ grants }) });
      expect(button(), String(grants)).toBeNull();
    }
  });

  it('says "1 session grant" for one, next to the approval mode', async () => {
    await open(view({ grants: 1 }));
    expect(controls()).toEqual(['chat.context-add', 'chat.approval', 'chat.grants']);
    const found = screen.getByRole('button', { name: '1 session grant' });
    expect(found).toBe(button());
    // Its text first: at 480 px and less the button shows its icon only (issue 216).
    expect(found.getAttribute('title')).toBe(`1 session grant\n${String(strings.grants?.hint)}`);
  });

  it.each([
    [2, '2 session grants'],
    [30, '30 session grants'],
    [999, '999 session grants'],
    [1000, '999+ session grants'],
    [10_000, '999+ session grants'],
    [Number.MAX_SAFE_INTEGER, '999+ session grants'],
  ])('says "%s" as "%s"', async (grants, label) => {
    await open(view({ grants }));
    expect(screen.getByRole('button', { name: label })).toBe(button());
  });

  it('runs opencode.approvals.show for the chat session on a click, and nothing else', async () => {
    await open(view({ grants: 3 }));
    posted = [];
    const found = button();
    if (!found) throw new Error('no button');
    fireEvent.click(found);
    expect(posted).toEqual([
      { type: 'command', command: WEBVIEW_ACTIONS.manageApprovals.command, sessionID: 'ses_a' },
    ]);
  });

  it('follows the count of the host: a grant added, one revoked, the last revoked', async () => {
    await open(view({ grants: 1 }));
    expect(button()?.textContent).toBe('1 session grant');
    await host({ type: 'patch', protocol: PROTOCOL, session: view({ grants: 4 }) });
    expect(button()?.textContent).toBe('4 session grants');
    await host({ type: 'patch', protocol: PROTOCOL, session: view({ grants: 3 }) });
    expect(button()?.textContent).toBe('3 session grants');
    await host({ type: 'patch', protocol: PROTOCOL, session: view() });
    expect(button()).toBeNull();
  });

  it('shows no button without the strings of the host, or for a session that is not known', async () => {
    const older: ChatStrings = { ...strings };
    delete older.grants;
    await open(view({ grants: 5 }), older);
    expect(button()).toBeNull();
    stop?.();
    root.replaceChildren();
    await open(view({ grants: 5, presence: 'loading' }));
    expect(button()).toBeNull();
  });

  describe('grantsText', () => {
    it('is none at 0 and without strings, and caps the number', () => {
      expect(grantsText(undefined, strings, 'en')).toBeUndefined();
      expect(grantsText(0, strings, 'en')).toBeUndefined();
      expect(grantsText(1, strings, 'en')).toBe('1 session grant');
      expect(grantsText(MAX_GRANTS_SHOWN, strings, 'en')).toBe('999 session grants');
      expect(grantsText(MAX_GRANTS_SHOWN + 1, strings, 'en')).toBe('999+ session grants');
      expect(grantsText(5, { ...strings, grants: undefined }, 'en')).toBeUndefined();
    });
  });
});
