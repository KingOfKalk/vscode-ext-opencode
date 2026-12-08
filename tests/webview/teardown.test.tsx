// @vitest-environment jsdom
// Review 1 of #249: Preact runs the cleanup of an unmounted effect after the next frame, not inside
// `render(null)`. The click-outside listener of an open list is removed from the document it was
// added to, so that a cleanup that comes after the page (or jsdom) is gone still finds it.
import { act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostMessage, InitMessage, ViewSession } from '../../src/chat/protocol';
import { PROTOCOL } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';

const identity = (key: string, ...args: unknown[]) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));

const SESSION: ViewSession = {
  id: 'ses_a',
  title: 'Teardown',
  status: 'idle',
  statusText: 'Idle',
  icon: 'circle-outline',
  presence: 'known',
  approval: 'asConfigured',
  review: 'perTask',
  agent: 'build',
  agentPicker: true,
  model: 'claude-sonnet-5-5',
  modelLabel: 'Claude Sonnet 5.5',
};

const INIT: InitMessage = {
  type: 'init',
  protocol: PROTOCOL,
  sessionID: 'ses_a',
  language: 'en',
  strings: chatStrings(identity),
  theme: 'dark',
  session: SESSION,
  agents: { list: [{ name: 'build' }, { name: 'plan' }] },
  connection: { state: 'connected', text: '', retry: false },
  history: { older: false, loadingOlder: false },
  messages: [],
};

describe('review 1 (#249): the list of a picker is closed by a click outside, also after the unmount', () => {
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

  beforeEach(() => {
    root = document.createElement('div');
    document.body.append(root);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    stop?.();
    stop = undefined;
    root.remove();
  });

  it.each(['chat.review-picker', 'chat.approval-picker', 'chat.agent-picker', 'chat.model-picker'])(
    '%s: open, unmounted, the global document gone before Preact runs the cleanup: the listener leaves the document it was added to',
    async (id) => {
      const doc = document;
      stop = start(api, root);
      await host(INIT);
      const picker = root.querySelector<HTMLElement>(`[data-oc-id="${id}"]`);
      expect(picker).not.toBeNull();
      if (!picker) return;
      await act(() => {
        fireEvent.click(picker);
      });
      expect(picker.getAttribute('data-oc-state')).toBe('expanded');
      const added = vi.spyOn(doc, 'removeEventListener');
      stop();
      stop = undefined;
      vi.stubGlobal('document', undefined);
      await new Promise((resolve) => setTimeout(resolve, 100));
      vi.unstubAllGlobals();
      expect(added).toHaveBeenCalledWith('mousedown', expect.any(Function), true);
    },
  );
});
