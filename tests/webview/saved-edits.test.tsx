// @vitest-environment jsdom
// SPEC-PERM-06, SPEC-PERM-04 AC-3 (#360): the header's warning of saved approvals that let edits
// past review mode "per change", in the app: the count of 1, 30, 2,000 and 10,000 "among the first"
// with Show and Remove, which run the host's commands for the chat's session; a failed read without
// the buttons; nothing for no warning, no strings or a count that is no count; the unattended badge's
// tooltip in "per change". EN and DE.
import { act, fireEvent } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChatStrings, HostMessage, InitMessage, ViewSession } from '../../src/chat/protocol';
import { PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';

const identity = (key: string, ...args: unknown[]) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));
const DE = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', '..', 'l10n', 'bundle.l10n.de.json'), 'utf8'),
) as Record<string, string>;
const deStrings = chatStrings((key, ...args) =>
  (DE[key] ?? key).replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
);
const strings = chatStrings(identity);

const BASE: ViewSession = {
  id: 'ses_a',
  title: 'Review',
  status: 'idle',
  statusText: 'Idle',
  icon: 'circle-outline',
  presence: 'known',
  approval: 'asConfigured',
  review: 'perChange',
};

const init = (
  session: Partial<ViewSession> = {},
  texts: ChatStrings = strings,
  language = 'en',
): InitMessage => ({
  type: 'init',
  protocol: PROTOCOL,
  sessionID: 'ses_a',
  language,
  strings: texts,
  theme: 'dark',
  session: { ...BASE, ...session },
  connection: { state: 'connected', text: '', retry: false },
  history: { older: false, loadingOlder: false },
  messages: [],
});

describe('the warning of saved edit approvals (SPEC-PERM-06, #360)', () => {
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
  const open = async (
    session: Partial<ViewSession> = {},
    texts?: ChatStrings,
    language?: string,
  ) => {
    stop = start(api, root);
    await host(init(session, texts, language));
  };
  const patch = (session: Partial<ViewSession>) =>
    host({ type: 'patch', protocol: PROTOCOL, session: { ...BASE, ...session } });
  const byId = (id: string) => [...root.querySelectorAll<HTMLElement>(`[data-oc-id="${id}"]`)];
  const warning = () => byId('chat.saved-edit-warning')[0];
  const text = () => byId('chat.saved-edit-text')[0]?.textContent;
  const commands = () =>
    posted.filter((message) => (message as { type?: string }).type === 'command');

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

  it('nothing without a warning; then 1, 30 and 2,000 with Show and Remove, in the header after the folder line', async () => {
    await open();
    expect(warning()).toBeUndefined();
    for (const [count, shown] of [
      [1, '1'],
      [30, '30'],
      [2000, '2,000'],
    ] as const) {
      await patch({ savedEdits: { state: 'found', count } });
      expect(text()).toBe(`Saved edit approvals bypass review (${shown})`);
      expect(warning()?.getAttribute('data-oc-state')).toBe('found');
      expect(warning()?.getAttribute('role')).toBe('status');
      expect(byId('chat.saved-edit-show')).toHaveLength(1);
      expect(byId('chat.saved-edit-remove')).toHaveLength(1);
    }
    expect(byId('chat.saved-edit-icon')[0]?.classList.contains('codicon-warning')).toBe(true);
    expect(warning()?.closest('[data-oc-id="chat.header"]')).not.toBeNull();
    expect(byId('chat.saved-edit-show')[0]?.title).toBe(strings.savedEdits?.showHint);
    expect(byId('chat.saved-edit-remove')[0]?.title).toBe(strings.savedEdits?.removeHint);
    await patch({});
    expect(warning()).toBeUndefined();
  });

  it('more than 10,000 saved approvals: the count among the first 10,000; with none among them, Show only', async () => {
    await open({ savedEdits: { state: 'found', count: 10_000, first: 10_000 } });
    expect(text()).toBe(
      'Saved edit approvals bypass review (10,000 among the first 10,000 saved approvals)',
    );
    expect(byId('chat.saved-edit-remove')).toHaveLength(1);
    await patch({ savedEdits: { state: 'found', count: 0, first: 10_000 } });
    expect(text()).toBe(
      'Saved edit approvals bypass review (0 among the first 10,000 saved approvals)',
    );
    expect(byId('chat.saved-edit-show')).toHaveLength(1);
    expect(byId('chat.saved-edit-remove')).toHaveLength(0);
  });

  it('a failed read: its text, no buttons', async () => {
    await open({ savedEdits: { state: 'failed' } });
    expect(warning()?.getAttribute('data-oc-state')).toBe('failed');
    expect(text()).toBe('Saved approvals could not be read; edits they allow are not held.');
    expect(byId('chat.saved-edit-show')).toHaveLength(0);
    expect(byId('chat.saved-edit-remove')).toHaveLength(0);
  });

  it('Show and Remove run the host commands for the chat session, nothing else', async () => {
    await open({ savedEdits: { state: 'found', count: 3 } });
    fireEvent.click(byId('chat.saved-edit-show')[0] as HTMLElement);
    fireEvent.click(byId('chat.saved-edit-remove')[0] as HTMLElement);
    expect(commands()).toEqual([
      {
        type: 'command',
        command: WEBVIEW_ACTIONS.showSavedEditApprovals.command,
        sessionID: 'ses_a',
      },
      {
        type: 'command',
        command: WEBVIEW_ACTIONS.removeSavedEditApprovals.command,
        sessionID: 'ses_a',
      },
    ]);
    expect(WEBVIEW_ACTIONS.showSavedEditApprovals.command).toBe(
      'opencode.session.showSavedEditApprovals',
    );
    expect(WEBVIEW_ACTIONS.removeSavedEditApprovals.command).toBe(
      'opencode.session.removeSavedEditApprovals',
    );
  });

  it('nothing for a count that is no count, or a host without the strings', async () => {
    await open();
    for (const count of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      await patch({ savedEdits: { state: 'found', count } });
      expect(warning(), String(count)).toBeUndefined();
    }
    await patch({ savedEdits: { state: 'found', count: 1, first: -5 } });
    expect(warning()).toBeUndefined();
    stop?.();
    root.replaceChildren();
    const old: Partial<ChatStrings> = { ...strings };
    delete old.savedEdits;
    stop = start(api, root);
    await host(init({ savedEdits: { state: 'found', count: 1 } }, old as ChatStrings));
    expect(warning()).toBeUndefined();
  });

  it('a long title, the unattended badge and the warning together: all three in the header', async () => {
    await open({
      title: 'A very long session title '.repeat(20),
      approval: 'unattended',
      savedEdits: { state: 'found', count: 30 },
    });
    expect(byId('chat.unattended-badge')).toHaveLength(1);
    expect(warning()).toBeDefined();
    // The text wraps in its own flex item; the buttons wrap below it (header.css).
    expect(warning()?.classList.contains('oc-saved-edits')).toBe(true);
    expect(byId('chat.saved-edit-text')[0]?.classList.contains('oc-saved-edits-text')).toBe(true);
  });

  it('the unattended badge says that edits still wait for review in "per change" (SPEC-PERM-04 AC-3)', async () => {
    await open({ approval: 'unattended' });
    expect(byId('chat.unattended-badge')[0]?.title).toBe(strings.approval.badgeHintPerChange);
    expect(byId('chat.unattended-badge')[0]?.title).toMatch(/Edits still wait for your review/);
    await patch({ approval: 'unattended', review: 'perTask' });
    expect(byId('chat.unattended-badge')[0]?.title).toBe(strings.approval.badgeHint);
  });

  it('in German, with the German number format', async () => {
    await open({ savedEdits: { state: 'found', count: 2000 } }, deStrings, 'de');
    expect(text()).toBe('Gespeicherte Freigaben für Änderungen umgehen die Prüfung (2.000)');
    expect(byId('chat.saved-edit-show')[0]?.textContent).toBe(deStrings.savedEdits?.show);
    expect(byId('chat.saved-edit-remove')[0]?.textContent).toBe(deStrings.savedEdits?.remove);
    expect(deStrings.savedEdits?.show).not.toBe('Show');
    await patch({ savedEdits: { state: 'failed' } });
    expect(text()).toBe(
      'Gespeicherte Freigaben konnten nicht gelesen werden; Änderungen, die sie erlauben, werden nicht angehalten.',
    );
  });
});
