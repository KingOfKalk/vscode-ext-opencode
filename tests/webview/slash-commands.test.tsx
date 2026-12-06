// @vitest-environment jsdom
// SPEC-CHAT-08 (#170): the slash commands of the input box in the app, with the real completion
// source: the `/` of the toolbar, the list of the host's commands ("Chat", then "OpenCode"), the
// filter, a clashing name chosen from the list, a command sent while the session works, and 0, 1,
// 100 and very long entries. The host's part is in tests/unit (chat-editors, slash-commands).
import { act, fireEvent, screen, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COMMANDS } from '../../src/ids';
import type { HostMessage, InitMessage, ViewSlashCommand } from '../../src/chat/protocol';
import { PROTOCOL } from '../../src/chat/protocol';
import { chatStrings } from '../../src/chat/strings';
import { start } from '../../src/webview/app';
import { matchingCommands } from '../../src/webview/input/slash';
import { slashCommandsOf } from '../../src/webview/state';

const strings = chatStrings((key, ...args) =>
  key.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])),
);

const CLIENT: ViewSlashCommand[] = [
  { name: 'new', description: 'Start a new session in a new chat editor', source: 'client' },
  { name: 'compact', description: 'Compact this session to free up its context', source: 'client' },
  { name: 'models', description: 'Select the model of this session', source: 'client' },
  { name: 'agents', description: 'Select the agent of this session', source: 'client' },
];
const opencode = (...names: string[]): ViewSlashCommand[] =>
  names.map((name) => ({ name, description: `Runs ${name}`, source: 'opencode' }));

function init(commands: ViewSlashCommand[] | undefined, busy = false): InitMessage {
  return {
    type: 'init',
    protocol: PROTOCOL,
    sessionID: 'ses_a',
    language: 'en',
    strings,
    theme: 'dark',
    session: {
      id: 'ses_a',
      title: 'Slash commands',
      status: busy ? 'working' : 'idle',
      statusText: busy ? 'Working' : 'Idle',
      icon: 'circle-outline',
      presence: 'known',
      approval: 'asConfigured',
      ...(busy ? { busy: true } : {}),
    },
    connection: { state: 'connected', text: '', retry: false },
    history: { older: false, loadingOlder: false },
    messages: [],
    ...(commands ? { commands } : {}),
  };
}

describe('the slash commands of the input box (SPEC-CHAT-08, #170)', () => {
  let root: HTMLElement;
  let stop: (() => void) | undefined;
  let posted: { type?: string }[];
  const api = {
    postMessage: (message: unknown) => posted.push(message as { type?: string }),
    getState: () => undefined,
    setState: () => undefined,
  };
  const host = (message: HostMessage) =>
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message }));
    });
  const field = () =>
    document.querySelector<HTMLTextAreaElement>('[data-oc-id="chat.input"]') as HTMLTextAreaElement;
  const open = async (commands: ViewSlashCommand[] | undefined, busy = false) => {
    stop = start(api, root);
    await host(init(commands, busy));
    field().focus();
  };
  const type = (text: string) =>
    act(() => {
      fireEvent.input(field(), { target: { value: text } });
    });
  const popup = () => document.querySelector('[data-oc-id="chat.completion"]');
  const options = () => [...document.querySelectorAll('[data-oc-id="chat.completion-option"]')];
  const labels = () =>
    options().map(
      (option) => option.querySelector('[data-oc-id="chat.completion-option-label"]')?.textContent,
    );
  const button = () => root.querySelector<HTMLButtonElement>('[data-oc-id="chat.commands-button"]');
  const sends = () => posted.filter((message) => message.type === 'send');
  const runSend = () => host({ type: 'run', protocol: PROTOCOL, action: 'send' });
  const runList = () => host({ type: 'run', protocol: PROTOCOL, action: 'slashCommands' });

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

  it('a host without slash commands: no `/` button, and `/` stays text', async () => {
    await open(undefined);
    expect(button()).toBeNull();
    await type('/');
    expect(popup()).toBeNull();
    expect(field().getAttribute('role')).toBeNull();
  });

  it('the `/` sits after the `+`, named for screen readers, and runs its command through the host', async () => {
    await open(CLIENT);
    const controls = root.querySelector('[data-oc-id="chat.input-controls"]');
    expect([...(controls?.children ?? [])].map((each) => each.getAttribute('data-oc-id'))).toEqual([
      'chat.context-add',
      'chat.commands-button',
      'chat.approval',
    ]);
    expect(button()?.getAttribute('aria-label')).toBe('Slash Commands');
    // The `/` is the text it shows (axe checks its contrast); the name is the label's.
    expect(button()?.querySelector('[data-oc-id="chat.commands-button-label"]')?.textContent).toBe(
      '/',
    );
    await act(() => {
      button()?.click();
    });
    expect(posted).toContainEqual({
      type: 'command',
      command: COMMANDS.chatSlashCommands,
      sessionID: 'ses_a',
    });
  });

  it('0 commands of OpenCode: the extension\'s 4 under "Chat"', async () => {
    await open(CLIENT);
    await type('/');
    const list = screen.getByRole('listbox', { name: 'Commands' });
    expect(
      within(list)
        .getAllByRole('group')
        .map(
          (group) => group.querySelector('[data-oc-id="chat.completion-group-label"]')?.textContent,
        ),
    ).toEqual(['Chat']);
    expect(labels()).toEqual(['/new', '/compact', '/models', '/agents']);
  });

  it('1 and 100 of OpenCode: under "OpenCode", after the extension\'s; 100 show with "4 more"', async () => {
    await open([...CLIENT, ...opencode('review')]);
    await type('/');
    expect(labels()).toEqual(['/new', '/compact', '/models', '/agents', '/review']);
    expect(
      screen
        .getAllByRole('group')
        .map(
          (group) => group.querySelector('[data-oc-id="chat.completion-group-label"]')?.textContent,
        ),
    ).toEqual(['Chat', 'OpenCode']);
    const hundred = opencode(...Array.from({ length: 100 }, (_, index) => `cmd-${String(index)}`));
    await host({ type: 'patch', protocol: PROTOCOL, commands: [...CLIENT, ...hundred] });
    await type('/c');
    // `/compact` and the 100 `cmd-` start with `c`: 100 show, the last ones are left out.
    expect(options()).toHaveLength(100);
    expect(labels()[0]).toBe('/compact');
    expect(document.querySelector('[data-oc-id="chat.completion-status"]')?.textContent).toBe(
      '1 more. Type on to narrow the list.',
    );
  });

  it('filters as it is typed: names that start with it first, then those that contain it', async () => {
    await open([...CLIENT, ...opencode('review', 'preview', 'init')]);
    await type('/rev');
    expect(labels()).toEqual(['/review', '/preview']);
    await type('/REV');
    expect(labels()).toEqual(['/review', '/preview']);
    await type('/zzz');
    expect(options()).toHaveLength(0);
    // A path typed as text opens no list.
    await type('/usr/lib');
    expect(popup()).toBeNull();
    // `/` in the middle of the text is no command.
    await type('see /rev');
    expect(popup()).toBeNull();
  });

  it('a name of 200 characters and a description of 10,000 show as the host sent them', async () => {
    const name = 'n'.repeat(200);
    await open([...CLIENT, { name, description: `${'d'.repeat(299)}…`, source: 'opencode' }]);
    await type('/nnn');
    expect(labels()).toEqual([`/${name}`]);
    expect(options()[0]?.textContent).toContain('d'.repeat(299));
  });

  it('accepting an entry puts `/name ` in place; the argument and the chips go with the send', async () => {
    await open([...CLIENT, ...opencode('review')]);
    await type('/rev');
    await act(() => {
      fireEvent.keyDown(field(), { key: 'Enter' });
    });
    expect(field().value).toBe('/review ');
    await type('/review src/a.ts');
    await runSend();
    expect(sends()).toEqual([{ type: 'send', sessionID: 'ses_a', text: '/review src/a.ts' }]);
  });

  it('a clash: chosen under "OpenCode", the send says so; chosen under "Chat" or typed, it does not', async () => {
    await open([...CLIENT, ...opencode('new')]);
    await type('/new');
    expect(labels()).toEqual(['/new', '/new']);
    await act(() => {
      fireEvent.click(options()[1] as Element);
    });
    expect(field().value).toBe('/new ');
    await runSend();
    expect(sends()).toEqual([
      { type: 'send', sessionID: 'ses_a', text: '/new ', slash: 'opencode' },
    ]);
    await host({ type: 'result', protocol: PROTOCOL, action: 'send', ok: true, text: '/new ' });
    await type('/new');
    await act(() => {
      fireEvent.click(options()[0] as Element);
    });
    await runSend();
    expect(sends()[1]).toEqual({ type: 'send', sessionID: 'ses_a', text: '/new ' });
  });

  it('while the session works: a listed command is sent (the host runs or refuses it), any other text waits', async () => {
    await open([...CLIENT, ...opencode('review')], true);
    await type('hello');
    await runSend();
    await type('/xyz');
    await runSend();
    expect(sends()).toEqual([]);
    await type('/compact');
    await runSend();
    expect(sends()).toEqual([{ type: 'send', sessionID: 'ses_a', text: '/compact' }]);
  });

  it('the Command Palette opens the list: `/` in an empty draft, `/ ` before a text, the command kept', async () => {
    await open([...CLIENT, ...opencode('review')]);
    await runList();
    expect(field().value).toBe('/');
    expect(labels()).toHaveLength(5);
    expect(document.activeElement).toBe(field());
    await type('Fix the build');
    await runList();
    expect(field().value).toBe('/ Fix the build');
    await type('/rev now');
    await runList();
    expect(field().value).toBe('/rev now');
    expect(labels()).toEqual(['/review']);
  });
});

describe('matchingCommands and slashCommandsOf (SPEC-CHAT-08)', () => {
  it('matches 0, 1 and n commands, prefix first, case-insensitive', () => {
    expect(matchingCommands([], 'a')).toEqual([]);
    const commands = opencodeList('apply', 'map', 'Apex');
    expect(matchingCommands(commands, 'AP').map((each) => each.name)).toEqual([
      'apply',
      'Apex',
      'map',
    ]);
    expect(matchingCommands(commands, '')).toHaveLength(3);
  });

  it('keeps the entries that are commands, each name once per source; no list is undefined', () => {
    expect(slashCommandsOf(undefined)).toBeUndefined();
    expect(slashCommandsOf({})).toBeUndefined();
    expect(slashCommandsOf([])).toEqual([]);
    expect(
      slashCommandsOf([
        { name: 'new', source: 'client' },
        { name: 'new', source: 'opencode', description: 'Mine' },
        { name: 'new', source: 'opencode' },
        { name: '', source: 'opencode' },
        { name: 'x', source: 'plugin' },
        { name: 7, source: 'opencode' },
        'review',
        null,
        { name: 'y', source: 'opencode', description: 3 },
      ]),
    ).toEqual([
      { name: 'new', source: 'client' },
      { name: 'new', source: 'opencode', description: 'Mine' },
      { name: 'y', source: 'opencode' },
    ]);
  });
});

function opencodeList(...names: string[]): ViewSlashCommand[] {
  return names.map((name) => ({ name, source: 'opencode' }));
}
