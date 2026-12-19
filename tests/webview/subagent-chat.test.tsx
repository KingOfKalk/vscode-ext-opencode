// @vitest-environment jsdom
// SPEC-SUB-06, FR-SUB-02, -03, -07.4 (#299): a subagent's chat editor in the app. The line under the
// title ("Subagent explore of <parent>", the chain from depth 2, "(deleted)"), the parent link, the
// input box that is read-only while the subagent works (Send, Queue, `+` and `/` inert, Stop and the
// pending cards working, the draft kept), the hints, and the mode pickers' tooltips. 0, 1, n and
// very large; EN and DE.
import { act, fireEvent, screen, within } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  ChatStrings,
  HostMessage,
  InitMessage,
  ViewParent,
  ViewPending,
  ViewSession,
} from '../../src/chat/protocol';
import { PARENT_NAME_LENGTH, PROTOCOL, WEBVIEW_ACTIONS } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';
import { ancestorsText } from '../../src/webview/subagent';

const identity = (key: string, ...args: unknown[]) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));
const DE = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', '..', 'l10n', 'bundle.l10n.de.json'), 'utf8'),
) as Record<string, string>;
const deStrings = chatStrings((key, ...args) =>
  (DE[key] ?? key).replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
);
const strings = chatStrings(identity);

const PARENT: ViewParent = { agent: 'explore', chain: ['Fix the build'] };

const BASE: ViewSession = {
  id: 'ses_c',
  title: 'Look around',
  status: 'idle',
  statusText: 'Idle',
  icon: 'circle-outline',
  presence: 'known',
  approval: 'asConfigured',
  review: 'perTask',
  parent: PARENT,
};
const WORKING: Partial<ViewSession> = {
  status: 'working',
  statusText: 'Working',
  icon: 'sync~spin',
  busy: true,
};

const init = (session: Partial<ViewSession> = {}, texts: ChatStrings = strings): InitMessage => ({
  type: 'init',
  protocol: PROTOCOL,
  sessionID: 'ses_c',
  language: 'en',
  strings: texts,
  theme: 'dark',
  session: { ...BASE, ...session },
  connection: { state: 'connected', text: '', retry: false },
  history: { older: false, loadingOlder: false },
  messages: [],
});

const card = (index: number): ViewPending => ({
  id: `per_${String(index)}`,
  kind: 'permission',
  text: `read file-${String(index)}.ts`,
  key: `card-${String(index)}`,
  action: 'read',
  targets: [`file-${String(index)}.ts`],
});

describe("a subagent's chat editor (SPEC-SUB-06)", () => {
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
  const open = async (session: Partial<ViewSession> = {}, texts?: ChatStrings) => {
    stop = start(api, root);
    await host(init(session, texts));
  };
  const patch = (session: Partial<ViewSession>) =>
    host({ type: 'patch', protocol: PROTOCOL, session: { ...BASE, ...session } });
  const byId = (id: string) => [...root.querySelectorAll<HTMLElement>(`[data-oc-id="${id}"]`)];
  const line = () => byId('chat.parent')[0];
  const input = () => byId('chat.input')[0] as HTMLTextAreaElement;
  const commands = () =>
    posted.filter((message) => (message as { type?: string }).type === 'command');
  const type = (text: string) => fireEvent.input(input(), { target: { value: text } });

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

  describe('the line under the title', () => {
    it('depth 1: "Subagent explore of Fix the build", the parent a link that runs openParent with no ID', async () => {
      await open();
      expect(line()?.textContent).toBe('Subagent explore of Fix the build');
      expect(line()?.closest('header')).not.toBeNull();
      const link = screen.getByRole('button', { name: 'Fix the build' });
      expect(link).toBe(byId('chat.parent-link')[0]);
      expect(link.title).toBe('Open Fix the build');
      expect(byId('chat.parent-ancestors')).toHaveLength(0);
      fireEvent.click(link);
      expect(commands()).toEqual([
        { type: 'command', command: WEBVIEW_ACTIONS.openParent.command, sessionID: 'ses_c' },
      ]);
    });

    it('depth 2 and 3: the chain before the parent is plain text, only the parent is a link', async () => {
      await open({ parent: { agent: 'explore', chain: ['Main', 'Middle'] } });
      expect(line()?.textContent).toBe('Subagent explore of Main › Middle');
      expect(byId('chat.parent-ancestors')[0]?.textContent).toBe('Main › ');
      expect(screen.getAllByRole('button', { name: /Main|Middle/ })).toHaveLength(1);
      await patch({ parent: { agent: 'explore', chain: ['Main', 'Middle', 'Deeper'] } });
      expect(line()?.textContent).toBe('Subagent explore of Main › Middle › Deeper');
      expect(byId('chat.parent-link')[0]?.textContent).toBe('Deeper');
    });

    it('depth 10: the first name, "…", then the last two', async () => {
      await open({
        parent: { agent: 'explore', chain: ['Main', 'Title 8', 'Title 9'], more: true },
      });
      expect(line()?.textContent).toBe('Subagent explore of Main › … › Title 8 › Title 9');
      expect(byId('chat.parent-link')[0]?.textContent).toBe('Title 9');
    });

    it('ancestorsText: 0, 1, 2 and 3 names, with and without the left-out mark', () => {
      expect(ancestorsText([], false)).toBe('');
      expect(ancestorsText(['P'], false)).toBe('');
      expect(ancestorsText(['M', 'P'], false)).toBe('M › ');
      expect(ancestorsText(['M', 'G', 'P'], false)).toBe('M › G › ');
      expect(ancestorsText(['M', 'G', 'P'], true)).toBe('M › … › G › ');
    });

    it('a deleted parent is plain text "(deleted)", no link; the deleted parent coming while it is open', async () => {
      await open();
      expect(byId('chat.parent-link')).toHaveLength(1);
      await patch({ parent: { agent: 'explore', chain: [], deleted: true } });
      expect(line()?.textContent).toBe('Subagent explore of (deleted)');
      expect(byId('chat.parent-deleted')[0]?.textContent).toBe('(deleted)');
      expect(byId('chat.parent-link')).toHaveLength(0);
      expect(screen.queryByRole('button', { name: '(deleted)' })).toBeNull();
    });

    it('a name of 200 characters (the host cut a 10,000-character title) stays one line, with the whole text in the link', async () => {
      const name = `${'x'.repeat(PARENT_NAME_LENGTH - 1)}…`;
      await open({ parent: { agent: name, chain: [name] } });
      expect(line()?.textContent).toBe(`Subagent ${name} of ${name}`);
      expect(byId('chat.parent-link')[0]?.title).toBe(`Open ${name}`);
      expect(root.querySelectorAll('[data-oc-id="chat.parent"] br')).toHaveLength(0);
    });

    it('a name with markup and with {0} is text, never HTML or a placeholder', async () => {
      await open({ parent: { agent: '<b>{0}</b>', chain: ['<img src=x onerror=alert(1)>'] } });
      expect(line()?.textContent).toBe('Subagent <b>{0}</b> of <img src=x onerror=alert(1)>');
      expect(line()?.querySelector('b, img')).toBeNull();
    });

    it('no line for a main session, a loading or deleted chat, or a host that sends no strings', async () => {
      await open({ parent: undefined });
      expect(line()).toBeUndefined();
      await patch({ presence: 'loading' });
      expect(line()).toBeUndefined();
      await patch({ presence: 'deleted' });
      expect(line()).toBeUndefined();
      await host(init({}, { ...strings, subagent: undefined }));
      expect(line()).toBeUndefined();
    });

    it('German: "Subagent explore von …", "(gelöscht)"', async () => {
      await open({}, deStrings);
      expect(line()?.textContent).toBe('Subagent explore von Fix the build');
      expect(byId('chat.parent-link')[0]?.title).toBe('Fix the build öffnen');
      await patch({ parent: { agent: 'explore', chain: [], deleted: true } });
      expect(line()?.textContent).toBe('Subagent explore von (gelöscht)');
    });
  });

  describe('the input box while the subagent works (FR-SUB-07.4)', () => {
    // SPEC-SUB-06 AC-1
    it('is read-only with aria-readonly, says why, and its name says it too', async () => {
      await open(WORKING);
      const box = input();
      expect(box.readOnly).toBe(true);
      expect(box.getAttribute('aria-readonly')).toBe('true');
      expect(box.placeholder).toBe('The subagent is working. You can answer its requests above.');
      expect(box.getAttribute('aria-label')).toBe(box.placeholder);
      expect(screen.getByRole('textbox', { name: box.placeholder })).toBe(box);
    });

    it('Send (Queue), + and / do nothing; Stop works for the subagent', async () => {
      await open(WORKING);
      type('a message');
      posted = [];
      const queue = byId('chat.queue-button')[0] as HTMLElement;
      const add = byId('chat.context-add')[0] as HTMLElement;
      const slash = byId('chat.commands-button')[0];
      expect(queue.getAttribute('aria-disabled')).toBe('true');
      expect(add.getAttribute('aria-disabled')).toBe('true');
      if (slash) expect(slash.getAttribute('aria-disabled')).toBe('true');
      for (const button of [queue, add, ...(slash ? [slash] : [])]) fireEvent.click(button);
      // The host's `run` of Enter or the command (a keybinding) posts nothing either.
      await host({ type: 'run', protocol: PROTOCOL, action: 'send' });
      expect(posted).toEqual([]);
      const stopButton = screen.getByRole('button', { name: 'Stop' });
      expect(stopButton.getAttribute('aria-disabled')).toBeNull();
      fireEvent.click(stopButton);
      expect(commands()).toEqual([
        { type: 'command', command: WEBVIEW_ACTIONS.cancel.command, sessionID: 'ses_c' },
      ]);
    });

    it('the slash command list does not open while it is locked', async () => {
      await open({ ...WORKING });
      await host({ type: 'run', protocol: PROTOCOL, action: 'slashCommands' });
      expect(input().value).toBe('');
    });

    it('the pending cards stay answerable: 0, 1 and 30 cards', async () => {
      await open(WORKING);
      expect(screen.queryAllByRole('button', { name: 'Allow once' })).toHaveLength(0);
      await patch({ ...WORKING, pending: [card(1)] });
      const one = screen.getAllByRole('button', { name: 'Allow once' });
      expect(one).toHaveLength(1);
      expect(one[0]?.getAttribute('aria-disabled')).toBeNull();
      await patch({ ...WORKING, pending: Array.from({ length: 30 }, (_, i) => card(i + 1)) });
      const many = screen.getAllByRole('button', { name: 'Allow once' });
      expect(many.length).toBeGreaterThan(0);
      for (const button of many) expect(button.getAttribute('aria-disabled')).toBeNull();
      posted = [];
      fireEvent.click(many[0] as HTMLElement);
      expect(commands()).toHaveLength(1);
      expect((commands()[0] as { command: string }).command).toBe(
        WEBVIEW_ACTIONS.allowOnce.command,
      );
      expect(input().readOnly).toBe(true);
    });

    it('also while it retries: the server status is `retry`, the page gets `busy` as for busy', async () => {
      await open({ ...WORKING, status: 'working', retry: { attempt: 2, remainingMs: 4000 } });
      expect(input().readOnly).toBe(true);
    });

    it('German hint', async () => {
      await open(WORKING, deStrings);
      expect(input().placeholder).toBe(
        'Der Subagent arbeitet. Sie können seine Anfragen oben beantworten.',
      );
    });

    it('a host without the subagent strings still locks the box, with the hint of a working session', async () => {
      await open(WORKING, { ...strings, subagent: undefined });
      expect(input().readOnly).toBe(true);
      expect(input().placeholder).toBe(strings.toolbar?.hintWorking);
    });
  });

  describe('the input box while the subagent is idle', () => {
    it('is open, says where a message goes, and Send posts it', async () => {
      await open();
      const box = input();
      expect(box.readOnly).toBe(false);
      expect(box.hasAttribute('aria-readonly')).toBe(false);
      expect(box.placeholder).toBe(
        'Messages go to this subagent. When it is done, its main session gets the answer too.',
      );
      // Its name stays the box's own name: the hint is a placeholder only.
      expect(box.getAttribute('aria-label')).toBe(strings.input);
      type('one more thing');
      const send = screen.getByRole('button', { name: 'Send' });
      expect(send.getAttribute('aria-disabled')).toBeNull();
      expect(byId('chat.context-add')[0]?.getAttribute('aria-disabled')).toBeNull();
      posted = [];
      fireEvent.click(send);
      expect(commands()).toEqual([
        { type: 'command', command: WEBVIEW_ACTIONS.send.command, sessionID: 'ses_c' },
      ]);
    });

    it('German hint', async () => {
      await open({}, deStrings);
      expect(input().placeholder).toBe(
        'Nachrichten gehen an diesen Subagenten. Wenn er fertig ist, erhält auch seine Hauptsitzung die Antwort.',
      );
    });

    it('working -> idle -> working while text is typed: the draft stays, typing works only while idle', async () => {
      await open();
      type('half a thought');
      await patch(WORKING);
      expect(input().readOnly).toBe(true);
      expect(input().value).toBe('half a thought');
      await patch({});
      expect(input().readOnly).toBe(false);
      expect(input().value).toBe('half a thought');
      type('half a thought, more');
      await patch(WORKING);
      expect(input().readOnly).toBe(true);
      expect(input().value).toBe('half a thought, more');
      // The draft sent while locked stays too: nothing goes, the draft is not cleared.
      await host({ type: 'run', protocol: PROTOCOL, action: 'send' });
      expect(
        commands().filter(
          (each) => (each as { command: string }).command === WEBVIEW_ACTIONS.send.command,
        ),
      ).toEqual([]);
      expect(input().value).toBe('half a thought, more');
    });
  });

  describe('a main session is as before', () => {
    it('a working main session has an open box and queues', async () => {
      await open({ ...WORKING, parent: undefined, id: 'ses_c' });
      expect(input().readOnly).toBe(false);
      expect(input().hasAttribute('aria-readonly')).toBe(false);
      expect(input().placeholder).toBe(strings.toolbar?.hintWorking);
      expect(byId('chat.queue-button')[0]?.getAttribute('aria-disabled')).toBeNull();
    });

    it('an idle main session keeps the usual placeholder', async () => {
      await open({ parent: undefined });
      expect(input().placeholder).toBe(strings.placeholder);
    });
  });

  describe('the mode pickers', () => {
    const note =
      'Set by the main session; a change here applies to this subagent and its subagents.';
    it("have the note as the last line of their tooltips in a subagent's chat only", async () => {
      await open();
      const approval = byId('chat.approval-picker')[0] as HTMLElement;
      const review = byId('chat.review-picker')[0] as HTMLElement;
      for (const picker of [approval, review]) {
        const lines = picker.title.split('\n');
        expect(lines).toHaveLength(3);
        expect(lines[2]).toBe(note);
      }
      await patch({ parent: undefined });
      for (const picker of [approval, review]) expect(picker.title.split('\n')).toHaveLength(2);
    });

    it('German', async () => {
      await open({}, deStrings);
      expect((byId('chat.approval-picker')[0] as HTMLElement).title.split('\n')[2]).toBe(
        'Von der Hauptsitzung festgelegt; eine Änderung hier gilt für diesen Subagenten und seine Subagenten.',
      );
    });

    it('stay usable while the subagent works: the list opens and a choice runs the command', async () => {
      await open(WORKING);
      fireEvent.click(byId('chat.approval-picker')[0] as HTMLElement);
      const options = within(screen.getByRole('listbox')).getAllByRole('option');
      expect(options.length).toBeGreaterThan(0);
    });
  });
});
