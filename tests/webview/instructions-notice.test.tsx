// @vitest-environment jsdom
// SPEC-CFG-04 (F3 of #19): the notice of an instructions update is one quiet line, "The agent got
// updated instructions", in English and German, never the text the agent got; it ends no answer.
import { act } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HostMessage, ViewMessage } from '../../src/chat/protocol';
import { PROTOCOL } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';

const DE = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', '..', 'l10n', 'bundle.l10n.de.json'), 'utf8'),
) as Record<string, string>;

const notice = (id: string): ViewMessage => ({ id, role: 'notice', notice: 'instructions' });

describe('the notice of an instructions update', () => {
  let stop: (() => void) | undefined;
  let root: HTMLElement;
  const api = {
    postMessage: () => undefined,
    getState: () => undefined,
    setState: () => undefined,
  };
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  const show = async (messages: ViewMessage[], language = 'en', withString = true) => {
    const strings = chatStrings((key) => (language === 'de' ? (DE[key] ?? key) : key));
    if (!withString) delete strings.instructionsUpdated;
    stop = start(api, root);
    await host({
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
    });
  };
  const notices = () =>
    Array.from(root.querySelectorAll('[data-oc-id="chat.instructions-notice"]'));

  beforeEach(() => {
    root = document.createElement('div');
    document.body.append(root);
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    root.remove();
  });

  it('1: one line between the messages, named by its text, and nothing more', async () => {
    await show([
      { id: 'msg_u', role: 'user', text: 'Hi' },
      { id: 'msg_a', role: 'assistant', parts: [{ kind: 'text', text: 'Done.', state: 'done' }] },
      notice('msg_n'),
      { id: 'msg_u2', role: 'user', text: 'Again' },
    ]);
    const [line, ...more] = notices();
    expect(more).toEqual([]);
    expect(line?.textContent).toBe('The agent got updated instructions');
    expect(line?.getAttribute('data-message-id')).toBe('msg_n');
    expect(line?.getAttribute('aria-label')).toBe('The agent got updated instructions');
    expect(line?.children).toHaveLength(0);
    // It is no answer: no heading "OpenCode", no step dot, no status row.
    expect(line?.querySelector('.oc-step-dot, [data-oc-id="chat.metrics"]')).toBeNull();
  });

  it('German, formal: the line in the language of VS Code', async () => {
    await show([notice('msg_n')], 'de');
    expect(notices()[0]?.textContent).toBe(DE['The agent got updated instructions']);
  });

  it('0: no string from the host, or a kind this page does not know: nothing is drawn', async () => {
    await show([notice('msg_n')], 'en', false);
    expect(notices()).toEqual([]);
    stop?.();
    root.replaceChildren();
    await show([{ id: 'msg_n', role: 'notice', notice: 'other' as 'instructions' }]);
    expect(notices()).toEqual([]);
  });

  it('n: many updates are a line each', async () => {
    await show(Array.from({ length: 5 }, (_, index) => notice(`msg_n${String(index)}`)));
    expect(notices()).toHaveLength(5);
  });
});
