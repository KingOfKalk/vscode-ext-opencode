// @vitest-environment jsdom
// SPEC-CHG-11, FR-CHG-12 (#229): the review mode picker of the input toolbar, in the app. It stands
// next to the approval mode picker and follows it: a button with the icon and the mode ("Review:
// Per task" is its name), a list of "Per change", "Per task" and "No review" above it, the strictest
// first (#360), with the keys of a drop-down, and a choice runs `opencode.session.setReviewMode`
// with the mode. Nothing shows for a host that sends no mode or no strings; the narrow layout hides
// the text, not the name. EN and DE.
import { act, fireEvent, screen, within } from '@testing-library/preact';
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
  review: 'perTask',
};

const init = (session: Partial<ViewSession> = {}, texts: ChatStrings = strings): InitMessage => ({
  type: 'init',
  protocol: PROTOCOL,
  sessionID: 'ses_a',
  language: 'en',
  strings: texts,
  theme: 'dark',
  session: { ...BASE, ...session },
  // The host sends the list of the agent picker beside the session (#188).
  ...(session.agentPicker ? { agents: { list: [{ name: 'build' }, { name: 'plan' }] } } : {}),
  connection: { state: 'connected', text: '', retry: false },
  history: { older: false, loadingOlder: false },
  messages: [],
});

describe('the review mode picker (SPEC-CHG-11, FR-CHG-12)', () => {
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
  const picker = () => byId('chat.review-picker')[0] as HTMLElement;
  const controls = () =>
    [...(root.querySelector('[data-oc-id="chat.input-controls"]')?.children ?? [])].map((each) =>
      each.getAttribute('data-oc-id'),
    );
  const options = () => within(screen.getByRole('listbox')).getAllByRole('option');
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

  // SPEC-CHG-11 AC-1
  it('stands right after the approval mode picker, before the session grants (AC-1: "Review: per task")', async () => {
    await open({ grants: 3 });
    expect(controls()).toEqual(['chat.context-add', 'chat.approval', 'chat.review', 'chat.grants']);
    expect(picker().textContent).toBe('Per task');
    expect(picker().getAttribute('aria-label')).toBe('Review: Per task');
    expect(picker().title.split('\n')[0]).toBe('Review: Per task');
    expect(picker().title.split('\n')[1]).toBe(strings.review?.descriptions.perTask);
    expect(screen.getByRole('button', { name: 'Review: Per task' })).toBe(picker());
    expect(picker().getAttribute('aria-haspopup')).toBe('listbox');
    expect(picker().getAttribute('aria-expanded')).toBe('false');
    expect(picker().hasAttribute('data-oc-state')).toBe(false);
  });

  it('the approval mode, the review mode and the session grants give way to their icon before the agent and the model (container rules of picker.css, #229): they carry oc-picker-fixed, the grants also oc-picker-grants; the agent and the model do not', async () => {
    await open({
      grants: 3,
      agent: 'build',
      agentPicker: true,
      model: 'claude-sonnet-5-5',
      modelLabel: 'Claude Sonnet 5.5',
    });
    const classes = (id: string) => byId(id)[0]?.className;
    expect(classes('chat.approval')).toContain('oc-picker-fixed');
    expect(classes('chat.review')).toContain('oc-picker-fixed');
    expect(classes('chat.grants')).toContain('oc-picker-fixed');
    expect(classes('chat.grants')).toContain('oc-picker-grants');
    expect(classes('chat.approval')).not.toContain('oc-picker-grants');
    expect(classes('chat.review')).not.toContain('oc-picker-grants');
    expect(byId('chat.agent-select')[0]?.className).not.toContain('oc-picker-fixed');
    // The agent alone gives way to its icon with Queue, Stop and the grants button in a narrow editor.
    expect(byId('chat.agent-select')[0]?.className).toContain('oc-picker-role');
    expect(byId('chat.model-select')[0]?.className).not.toContain('oc-picker-fixed');
    // Without grants there is no grants picker for the rules to look for.
    await patch({ grants: 0 });
    expect(byId('chat.grants')).toHaveLength(0);
  });

  it('shows "No review" for a session in it, and the host\'s next mode without a new button', async () => {
    await open({ review: 'none' });
    expect(picker().textContent).toBe('No review');
    expect(picker().getAttribute('aria-label')).toBe('Review: No review');
    const before = picker();
    await patch({ review: 'perTask' });
    expect(picker()).toBe(before);
    expect(picker().textContent).toBe('Per task');
  });

  it('the narrow layout (#216) hides the text and the chevron by their classes and keeps the name', async () => {
    await open();
    // tokens.css sets --oc-toolbar-label-display: none at 480 px and less, for these classes.
    expect(byId('chat.review-text')[0]?.classList.contains('oc-picker-text')).toBe(true);
    expect(byId('chat.review-chevron-icon')[0]?.classList.contains('oc-picker-chevron')).toBe(true);
    expect(byId('chat.review-icon')[0]?.classList.contains('codicon-diff')).toBe(true);
    expect(picker().getAttribute('aria-label')).toBe('Review: Per task');
    await patch({ review: 'none' });
    expect(byId('chat.review-icon')[0]?.classList.contains('codicon-circle-slash')).toBe(true);
    await patch({ review: 'perChange' });
    expect(byId('chat.review-icon')[0]?.classList.contains('codicon-eye')).toBe(true);
    expect(picker().getAttribute('aria-label')).toBe('Review: Per change');
  });

  it('shows "Per change" for a session in it, with the open eye and the description in the tooltip (#360)', async () => {
    await open({ review: 'perChange' });
    expect(picker().textContent).toBe('Per change');
    expect(picker().getAttribute('aria-label')).toBe('Review: Per change');
    expect(picker().title.split('\n')).toEqual([
      'Review: Per change',
      strings.review?.descriptions.perChange,
    ]);
    expect(byId('chat.review-icon')[0]?.classList.contains('codicon-eye')).toBe(true);
  });

  it('shows no picker for a host that sends no mode, no strings, an unknown mode or a session not known yet; the approval picker stays', async () => {
    await open({ review: undefined });
    expect(byId('chat.review')).toHaveLength(0);
    expect(controls()).toEqual(['chat.context-add', 'chat.approval']);
    // A mode of a later version is no mode of this one.
    await patch({ review: 'perFile' as unknown as ViewSession['review'] });
    expect(byId('chat.review')).toHaveLength(0);
    await patch({ presence: 'loading' });
    expect(byId('chat.review')).toHaveLength(0);
    stop?.();
    root.replaceChildren();
    const old: Partial<ChatStrings> = { ...strings };
    delete old.review;
    stop = start(api, root);
    await host(init({}, old as ChatStrings));
    expect(byId('chat.review')).toHaveLength(0);
    expect(byId('chat.approval-picker')).toHaveLength(1);
  });

  it('opens a list of three options, the strictest first, with the current one checked, by a click', async () => {
    await open();
    fireEvent.click(picker());
    await act(() => undefined);
    expect(picker().getAttribute('aria-expanded')).toBe('true');
    expect(picker().getAttribute('data-oc-state')).toBe('expanded');
    const list = screen.getByRole('listbox', { name: 'Review mode' });
    expect(document.activeElement).toBe(list);
    expect(options().map((option) => option.textContent)).toEqual([
      `Per change${String(strings.review?.descriptions.perChange)}`,
      `Per task${String(strings.review?.descriptions.perTask)}`,
      `No review${String(strings.review?.descriptions.none)}`,
    ]);
    expect(options().map((option) => option.getAttribute('aria-selected'))).toEqual([
      'false',
      'true',
      'false',
    ]);
    expect(byId('chat.review-check-icon')).toHaveLength(1);
    expect(options()[1]?.getAttribute('data-oc-state')).toBe('active');
    // A second click closes it, the focus on the button.
    fireEvent.click(picker());
    await act(() => undefined);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(picker());
  });

  it('choosing "No review" with a click runs the command with the mode and closes the list; the picker shows what the host sends', async () => {
    await open();
    fireEvent.click(picker());
    await act(() => undefined);
    fireEvent.click(options()[2] as HTMLElement);
    await act(() => undefined);
    expect(commands()).toEqual([
      {
        type: 'command',
        command: WEBVIEW_ACTIONS.setReviewMode.command,
        sessionID: 'ses_a',
        reviewMode: 'none',
      },
    ]);
    expect(WEBVIEW_ACTIONS.setReviewMode.command).toBe('opencode.session.setReviewMode');
    expect(screen.queryByRole('listbox')).toBeNull();
    // Not saved yet (or never): still the mode the host sent.
    expect(picker().textContent).toBe('Per task');
    await patch({ review: 'none' });
    expect(picker().textContent).toBe('No review');
  });

  it('keys: Down opens it on the current mode; Down and Up move, Home and End jump, Enter and Space choose, Escape and Shift+Tab close it', async () => {
    await open({ review: 'none' });
    picker().focus();
    fireEvent.keyDown(picker(), { key: 'ArrowDown' });
    await act(() => undefined);
    expect(options().map((option) => option.getAttribute('data-oc-state'))).toEqual([
      null,
      null,
      'active',
    ]);
    const list = screen.getByRole('listbox');
    fireEvent.keyDown(list, { key: 'ArrowUp' });
    await act(() => undefined);
    expect(options()[1]?.getAttribute('data-oc-state')).toBe('active');
    fireEvent.keyDown(list, { key: 'End' });
    await act(() => undefined);
    expect(options()[2]?.getAttribute('data-oc-state')).toBe('active');
    fireEvent.keyDown(list, { key: 'Home' });
    await act(() => undefined);
    expect(options()[0]?.getAttribute('data-oc-state')).toBe('active');
    // Enter chooses the active one.
    fireEvent.keyDown(list, { key: 'Enter' });
    await act(() => undefined);
    expect(commands()).toMatchObject([{ reviewMode: 'perChange' }]);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(picker());
    // Up on the button opens it too; Space chooses.
    fireEvent.keyDown(picker(), { key: 'ArrowUp' });
    await act(() => undefined);
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getByRole('listbox'), { key: ' ' });
    await act(() => undefined);
    expect(commands()).toMatchObject([{ reviewMode: 'perChange' }, { reviewMode: 'none' }]);
    // Escape and Shift+Tab close it without choosing.
    for (const key of [{ key: 'Escape' }, { key: 'Tab', shiftKey: true }]) {
      fireEvent.keyDown(picker(), { key: 'ArrowDown' });
      await act(() => undefined);
      fireEvent.keyDown(screen.getByRole('listbox'), key);
      await act(() => undefined);
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(document.activeElement).toBe(picker());
    }
    expect(commands()).toHaveLength(2);
  });

  it('a click outside, and the focus leaving, close it without choosing', async () => {
    await open();
    fireEvent.click(picker());
    await act(() => undefined);
    fireEvent.mouseDown(document.body);
    await act(() => undefined);
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.click(picker());
    await act(() => undefined);
    fireEvent.blur(screen.getByRole('listbox'), { relatedTarget: document.body });
    await act(() => undefined);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(commands()).toEqual([]);
  });

  it('the list of the approval mode and the list of the review mode are two lists, each with its own IDs', async () => {
    await open();
    fireEvent.click(picker());
    await act(() => undefined);
    expect(byId('chat.review-list')).toHaveLength(1);
    expect(byId('chat.approval-list')).toHaveLength(0);
    expect(byId('chat.review-option')).toHaveLength(3);
    expect(byId('chat.review-option-label').map((label) => label.textContent)).toEqual([
      'Per change',
      'Per task',
      'No review',
    ]);
    expect(byId('chat.review-option-description')).toHaveLength(3);
  });

  it('in German: "Prüfung: Pro Aufgabe", "Pro Änderung", "Keine", and the list named "Prüfmodus"', async () => {
    await open({}, deStrings);
    expect(picker().textContent).toBe('Pro Aufgabe');
    expect(picker().getAttribute('aria-label')).toBe('Prüfung: Pro Aufgabe');
    fireEvent.click(picker());
    await act(() => undefined);
    expect(screen.getByRole('listbox', { name: 'Prüfmodus' })).toBeTruthy();
    expect(byId('chat.review-option-label').map((label) => label.textContent)).toEqual([
      'Pro Änderung',
      'Pro Aufgabe',
      'Keine',
    ]);
    // The texts are German, none left in English.
    const texts = byId('chat.review-option-description').map((each) => each.textContent ?? '');
    for (const text of texts) expect(text).not.toBe('');
    expect(texts).toEqual([
      deStrings.review?.descriptions.perChange,
      deStrings.review?.descriptions.perTask,
      deStrings.review?.descriptions.none,
    ]);
    expect(texts.join(' ')).not.toMatch(/\bthe\b|\bchanges\b/);
  });
});
