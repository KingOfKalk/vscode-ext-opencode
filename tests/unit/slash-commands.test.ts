// SPEC-CHAT-08 (#170): the slash commands without the chat editor. What OpenCode's list gives
// (`commandsOf`, the catalog that reads it on connect and on `command.updated`), how a text that is
// sent names a command (`splitSlash`, `slashCall`: a clash, an unknown `/xyz`, `/` in the middle),
// the list of the chat editors, and the custom commands the user allowed (kept per workspace, as
// digests; the modal is in slash-confirm.test.ts). 0, 1, n and very large: 0, 1, 100 and 1001
// commands, names of 200 and 10,000 characters, descriptions of 10,000.
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import type { ApiClient } from '../../src/api/client';
import {
  COMMAND_DEBOUNCE_MS,
  COMMAND_DESCRIPTION_LENGTH,
  COMMAND_MAX_WAIT_MS,
  CommandCatalog,
  commandsOf,
  isCommandName,
  MAX_COMMAND_NAME_LENGTH,
  MAX_COMMANDS,
} from '../../src/api/commands';
import type { ConnectionStatus } from '../../src/api/connection';
import { OpenCodeError } from '../../src/api/errors';
import type { Json } from '../../src/api/json';
import { RETRY_DELAYS_MS } from '../../src/api/providers';
import { MAX_LISTED_COMMAND_NAME } from '../../src/chat/protocol';
import {
  AllowedCommands,
  CLIENT_COMMANDS,
  MAX_ALLOWED_COMMANDS,
  slashCall,
  viewCommands,
} from '../../src/chat/slash';
import { sha256 } from '../../src/chat/slashCommands';
import { splitSlash } from '../../src/chat/slashText';
import { SessionStore } from '../../src/store/store';
import { format } from './l10n-format';

const many = (count: number, prefix = 'cmd'): Json[] =>
  Array.from({ length: count }, (_, index) => ({ name: `${prefix}${String(index)}` }));

describe('commandsOf (SPEC-CHAT-08, F5): what the list of OpenCode gives', () => {
  it('is empty for no commands (the catalog has not loaded yet)', () => {
    expect(commandsOf([])).toEqual({ commands: [], more: 0 });
  });

  it('keeps one command with its description, one without, in the order OpenCode lists them', () => {
    expect(commandsOf([{ name: 'ship', description: '  Ship it  ' }])).toEqual({
      commands: [{ name: 'ship', description: 'Ship it' }],
      more: 0,
    });
    expect(
      commandsOf([{ name: 'init', description: 'Create AGENTS.md' }, { name: 'bare' }]).commands,
    ).toEqual([{ name: 'init', description: 'Create AGENTS.md' }, { name: 'bare' }]);
  });

  it('keeps 100 commands, and cuts a list past MAX_COMMANDS, counting what it leaves out', () => {
    expect(commandsOf(many(100)).commands).toHaveLength(100);
    const cut = commandsOf(many(MAX_COMMANDS + 1));
    expect(cut.commands).toHaveLength(MAX_COMMANDS);
    expect(cut.commands.at(-1)?.name).toBe(`cmd${String(MAX_COMMANDS - 1)}`);
    expect(cut.more).toBe(1);
  });

  it('keeps a name of 200 and of MAX_COMMAND_NAME_LENGTH (10,000) characters, leaves out a longer one', () => {
    const names = [
      'a'.repeat(200),
      'b'.repeat(MAX_COMMAND_NAME_LENGTH),
      'c'.repeat(MAX_COMMAND_NAME_LENGTH + 1),
    ];
    expect(commandsOf(names.map((name) => ({ name }))).commands.map((one) => one.name)).toEqual(
      names.slice(0, 2),
    );
  });

  it('leaves out what cannot be typed as one word: no name, white space, a hidden character; and a name twice', () => {
    const listed: Json[] = [
      {},
      { name: 7 },
      { name: '' },
      { name: 'two words' },
      { name: 'line\nbreak' },
      { name: 'tab\there' },
      { name: 'rev\u200biew' },
      { name: 'right\u202eleft' },
      { name: 'ctl\u0007' },
      { name: 'ok' },
      { name: 'ok', description: 'second' },
      { name: 'git/commit' },
      { name: 'ünïcödé' },
    ];
    expect(commandsOf(listed).commands).toEqual([
      { name: 'ok' },
      { name: 'git/commit' },
      { name: 'ünïcödé' },
    ]);
    expect(isCommandName('ok')).toBe(true);
    expect(isCommandName('a b')).toBe(false);
  });

  it('cuts a description of 10,000 characters with "…" and shows hidden characters as escapes', () => {
    const [long] = commandsOf([{ name: 'x', description: 'd'.repeat(10_000) }]).commands;
    expect(long?.description).toBe(`${'d'.repeat(COMMAND_DESCRIPTION_LENGTH)}…`);
    const [hidden] = commandsOf([
      { name: 'y', description: 'one\ntwo \u202eevil\u200b [x](command:z)' },
    ]).commands;
    expect(hidden?.description).toBe('one\\ntwo \\u{202E}evil\\u{200B} [x](command:z)');
    // An empty description, or one of spaces, is none.
    expect(commandsOf([{ name: 'z', description: '   ' }]).commands).toEqual([{ name: 'z' }]);
  });

  it('remembers at most MAX_COMMANDS names to drop a name twice: past the cap every entry is one more (N3)', () => {
    const repeated: Json[] = [...many(MAX_COMMANDS), ...many(5000, 'late'), ...many(3)];
    const { commands, more } = commandsOf(repeated);
    expect(commands).toHaveLength(MAX_COMMANDS);
    expect(more).toBe(5003);
    // Under the cap a name twice is left out and not counted.
    expect(commandsOf([...many(2), ...many(2)])).toEqual({
      commands: [{ name: 'cmd0' }, { name: 'cmd1' }],
      more: 0,
    });
  });
});

class FakeConnection {
  status: ConnectionStatus = { state: 'disconnected' };
  client: ApiClient | undefined;
  private readonly listeners = new Set<(status: ConnectionStatus) => void>();
  readonly commands: Mock<(directory: string, signal?: AbortSignal) => Promise<Json[]>> = vi.fn();

  constructor() {
    this.client = { commands: this.commands } as unknown as ApiClient;
  }

  onDidChangeState(listener: (status: ConnectionStatus) => void) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  set(status: ConnectionStatus): void {
    this.status = status;
    for (const listener of [...this.listeners]) listener(status);
  }
}

describe('CommandCatalog (SPEC-CHAT-08, F5)', () => {
  let connection: FakeConnection;
  let store: SessionStore;
  let warnings: string[];
  let catalog: CommandCatalog;
  let changes: number;
  const builtIns: Json[] = [{ name: 'init' }, { name: 'review' }];

  beforeEach(() => {
    vi.useFakeTimers();
    connection = new FakeConnection();
    store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    warnings = [];
    catalog = new CommandCatalog({
      connection,
      store,
      directory: () => '/work/api',
      log: { debug: () => undefined, warn: (message) => warnings.push(message) },
    });
    changes = 0;
    catalog.onDidChange(() => changes++);
  });

  afterEach(() => {
    catalog.dispose();
    vi.useRealTimers();
  });

  const connect = async () => {
    connection.set({ state: 'connected', version: '2.4.2' });
    await vi.advanceTimersByTimeAsync(0);
  };

  it('reads nothing until the connection is up, and has nothing', () => {
    expect(catalog.state).toEqual({ commands: [], more: 0, loaded: false });
    expect(catalog.has('init')).toBe(false);
    expect(connection.commands).not.toHaveBeenCalled();
  });

  it('reads the commands of the session root folder on connect', async () => {
    connection.commands.mockResolvedValue(builtIns);
    await connect();
    expect(connection.commands).toHaveBeenCalledExactlyOnceWith(
      '/work/api',
      expect.any(AbortSignal),
    );
    expect(catalog.state.loaded).toBe(true);
    expect(catalog.state.commands.map((one) => one.name)).toEqual(['init', 'review']);
    expect(catalog.has('review')).toBe(true);
    expect(catalog.has('/review')).toBe(false);
    expect(changes).toBe(1);
  });

  it('reads again after 1, 2 and 4 s while the list is empty (it loads lazily), and then stops', async () => {
    connection.commands.mockResolvedValue([]);
    await connect();
    for (const delay of RETRY_DELAYS_MS) await vi.advanceTimersByTimeAsync(delay);
    expect(connection.commands).toHaveBeenCalledTimes(1 + RETRY_DELAYS_MS.length);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.commands).toHaveBeenCalledTimes(1 + RETRY_DELAYS_MS.length);
    expect(catalog.state).toEqual({ commands: [], more: 0, loaded: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reads again once per burst of `command.updated`, not on other catalog events', async () => {
    connection.commands.mockResolvedValue(builtIns);
    await connect();
    connection.commands.mockResolvedValue([...builtIns, { name: 'ship', description: 'Ship' }]);
    store.applyEvent({ type: 'agent.updated', data: {}, raw: {} });
    await vi.advanceTimersByTimeAsync(COMMAND_DEBOUNCE_MS);
    expect(connection.commands).toHaveBeenCalledTimes(1);
    for (let index = 0; index < 3; index++) {
      store.applyEvent({ type: 'command.updated', data: {}, raw: {} });
    }
    await vi.advanceTimersByTimeAsync(COMMAND_DEBOUNCE_MS);
    expect(connection.commands).toHaveBeenCalledTimes(2);
    expect(catalog.has('ship')).toBe(true);
    expect(changes).toBe(2);
  });

  it('tells its listeners only when the list changed, and keeps the same state object until then', async () => {
    connection.commands.mockResolvedValue(builtIns);
    await connect();
    const before = catalog.state;
    store.applyEvent({ type: 'command.updated', data: {}, raw: {} });
    await vi.advanceTimersByTimeAsync(COMMAND_DEBOUNCE_MS);
    expect(connection.commands).toHaveBeenCalledTimes(2);
    expect(changes).toBe(1);
    expect(catalog.state).toBe(before);
  });

  it('keeps what it has when a read fails, and logs the error type only', async () => {
    connection.commands.mockResolvedValue(builtIns);
    await connect();
    connection.commands.mockRejectedValue(
      new OpenCodeError(500, 'Boom', 'Boom: /secret/path', undefined),
    );
    store.applyEvent({ type: 'command.updated', data: {}, raw: {} });
    await vi.advanceTimersByTimeAsync(COMMAND_DEBOUNCE_MS);
    expect(catalog.state.commands).toHaveLength(2);
    expect(warnings).toEqual(['Reading the commands failed: Boom (500)']);
  });

  it('marks the list as not loaded when the connection drops, and reads again when it is back', async () => {
    connection.commands.mockResolvedValue(builtIns);
    await connect();
    connection.set({ state: 'disconnected' });
    expect(catalog.state.loaded).toBe(false);
    expect(catalog.has('init')).toBe(true);
    await connect();
    expect(catalog.state.loaded).toBe(true);
    expect(connection.commands).toHaveBeenCalledTimes(2);
  });

  it('has a catalog of 1001 commands as MAX_COMMANDS of them', async () => {
    connection.commands.mockResolvedValue(many(MAX_COMMANDS + 1));
    await connect();
    expect(catalog.state.commands).toHaveLength(MAX_COMMANDS);
    expect(catalog.state.more).toBe(1);
    expect(catalog.has(`cmd${String(MAX_COMMANDS)}`)).toBe(false);
  });

  it('reads a burst of `command.updated` that goes on at the latest COMMAND_MAX_WAIT_MS after its first event (N2)', async () => {
    connection.commands.mockResolvedValue(builtIns);
    await connect();
    // An event every 100 ms for 10 s: without the cap the debounce would never end.
    for (let elapsed = 0; elapsed < 10_000; elapsed += 100) {
      store.applyEvent({ type: 'command.updated', data: {}, raw: {} });
      await vi.advanceTimersByTimeAsync(100);
    }
    const reads = connection.commands.mock.calls.length - 1;
    expect(reads).toBeGreaterThanOrEqual(Math.floor(10_000 / COMMAND_MAX_WAIT_MS) - 1);
    expect(reads).toBeLessThanOrEqual(Math.ceil(10_000 / COMMAND_MAX_WAIT_MS) + 1);
    // One event alone: read after COMMAND_DEBOUNCE_MS, not later.
    await vi.advanceTimersByTimeAsync(COMMAND_MAX_WAIT_MS);
    const before = connection.commands.mock.calls.length;
    store.applyEvent({ type: 'command.updated', data: {}, raw: {} });
    await vi.advanceTimersByTimeAsync(COMMAND_DEBOUNCE_MS - 1);
    expect(connection.commands).toHaveBeenCalledTimes(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(connection.commands).toHaveBeenCalledTimes(before + 1);
  });

  it('lets a slow read finish under a steady stream of `command.updated`, then reads again (round 3)', async () => {
    connection.commands.mockResolvedValue(builtIns);
    await connect();
    // Each read takes 5 s, longer than COMMAND_MAX_WAIT_MS, and finds one more command.
    let served = 0;
    let aborted = 0;
    connection.commands.mockImplementation(
      (_directory: string, signal?: AbortSignal) =>
        new Promise<Json[]>((resolve, reject) => {
          let done = false;
          const timer = setTimeout(() => {
            done = true;
            served++;
            resolve([...builtIns, ...many(served)]);
          }, 5_000);
          signal?.addEventListener('abort', () => {
            if (done) return;
            aborted++;
            clearTimeout(timer);
            reject(new Error('aborted'));
          });
        }),
    );
    for (let elapsed = 0; elapsed < 20_000; elapsed += 100) {
      store.applyEvent({ type: 'command.updated', data: {}, raw: {} });
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(aborted).toBe(0);
    expect(served).toBeGreaterThanOrEqual(3);
    expect(catalog.state.commands.length).toBeGreaterThan(builtIns.length);
    // The stream ends: the read on its way and one more, then quiet.
    await vi.advanceTimersByTimeAsync(20_000);
    const calls = connection.commands.mock.calls.length;
    expect(served).toBe(calls - 1);
    expect(catalog.state.commands).toHaveLength(builtIns.length + served);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(connection.commands.mock.calls.length).toBe(calls);
    expect(aborted).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('splitSlash and slashCall (SPEC-CHAT-08): which command a text that is sent names', () => {
  const opencode = new Set(['review', 'init', 'new', 'x'.repeat(10_000), 'git/commit']);
  const has = (name: string) => opencode.has(name);

  it('reads `/name` at the very start, up to the first white space; the rest, trimmed, is the argument', () => {
    expect(splitSlash('/review')).toEqual({ name: 'review', text: '' });
    expect(splitSlash('/review src/a.ts')).toEqual({ name: 'review', text: 'src/a.ts' });
    expect(splitSlash('/review   two words  ')).toEqual({ name: 'review', text: 'two words' });
    expect(splitSlash('/review\nline one\nline two\n')).toEqual({
      name: 'review',
      text: 'line one\nline two',
    });
    expect(splitSlash('/review\tx')).toEqual({ name: 'review', text: 'x' });
  });

  it('reads no command from `/` in the middle, after a space or a line, or `/` alone', () => {
    for (const text of ['see /review', ' /review', '\n/review', '/', '/ review', 'review']) {
      expect(splitSlash(text)).toBeUndefined();
      expect(slashCall(text, has)).toBeUndefined();
    }
  });

  it("runs the extension's own commands, each without OpenCode", () => {
    for (const name of CLIENT_COMMANDS) {
      expect(slashCall(`/${name}`, () => false)).toEqual({ kind: 'client', name, text: '' });
    }
    expect(slashCall('/new Fix the build', has)).toEqual({
      kind: 'client',
      name: 'new',
      text: 'Fix the build',
    });
  });

  it("/rename names the extension's command alone and with a title, whatever the title holds (#222)", () => {
    expect(slashCall('/rename', () => false)).toEqual({ kind: 'client', name: 'rename', text: '' });
    expect(slashCall('/rename x', () => false)).toEqual({
      kind: 'client',
      name: 'rename',
      text: 'x',
    });
    expect(slashCall('/rename   two  words \n', () => false)).toEqual({
      kind: 'client',
      name: 'rename',
      text: 'two  words',
    });
    const long = 'y'.repeat(10_000);
    expect(slashCall(`/rename ${long}`, () => false)).toEqual({
      kind: 'client',
      name: 'rename',
      text: long,
    });
    // A text that starts with a space is a message; OpenCode's own `rename` wins only from the list.
    expect(slashCall(' /rename x', () => false)).toBeUndefined();
    expect(slashCall('/rename x', (name) => name === 'rename')).toMatchObject({ kind: 'client' });
    expect(slashCall('/rename x', (name) => name === 'rename', 'opencode')).toEqual({
      kind: 'opencode',
      name: 'rename',
      text: 'x',
    });
  });

  it("runs OpenCode's commands, a name of 10,000 characters too; an unknown `/xyz` is a message", () => {
    expect(slashCall('/review src', has)).toEqual({
      kind: 'opencode',
      name: 'review',
      text: 'src',
    });
    expect(slashCall('/git/commit', has)).toEqual({
      kind: 'opencode',
      name: 'git/commit',
      text: '',
    });
    const long = `/${'x'.repeat(10_000)} a`;
    expect(slashCall(long, has)).toEqual({ kind: 'opencode', name: 'x'.repeat(10_000), text: 'a' });
    expect(slashCall('/xyz do it', has)).toBeUndefined();
    expect(slashCall('/usr/lib is a path', has)).toBeUndefined();
    // Case matters: OpenCode's names are its own.
    expect(slashCall('/Review', has)).toBeUndefined();
  });

  it("a clash: the extension's command wins, OpenCode's runs only when chosen from the list", () => {
    expect(slashCall('/new', has)).toEqual({ kind: 'client', name: 'new', text: '' });
    expect(slashCall('/new x', has, 'opencode')).toEqual({
      kind: 'opencode',
      name: 'new',
      text: 'x',
    });
    // OpenCode no longer has it: the extension's runs.
    expect(slashCall('/new', () => false, 'opencode')).toEqual({
      kind: 'client',
      name: 'new',
      text: '',
    });
    // A pick says nothing about a name of OpenCode alone.
    expect(slashCall('/review', has, 'opencode')).toEqual({
      kind: 'opencode',
      name: 'review',
      text: '',
    });
  });
});

describe('viewCommands (SPEC-CHAT-08): the list of the chat editors', () => {
  const t = format;

  it("lists the extension's own commands first, with what they do, for 0 commands of OpenCode", () => {
    expect(viewCommands([], t)).toEqual([
      { name: 'new', description: 'Start a new session in a new chat editor', source: 'client' },
      {
        name: 'compact',
        description: 'Compact this session to free up its context',
        source: 'client',
      },
      { name: 'models', description: 'Select the model of this session', source: 'client' },
      { name: 'agents', description: 'Select the agent of this session', source: 'client' },
      { name: 'rename', description: 'Rename this session', source: 'client' },
      {
        name: 'undo',
        description: 'Revert to before the last message, one more each time',
        source: 'client',
      },
      {
        name: 'redo',
        description: 'Restore the next reverted message, at the end the whole revert',
        source: 'client',
      },
    ]);
  });

  it("then OpenCode's, 1 and 100, in its order, a clashing name too", () => {
    const one = viewCommands([{ name: 'init', description: 'Create AGENTS.md' }], t);
    expect(one.slice(7)).toEqual([
      { name: 'init', description: 'Create AGENTS.md', source: 'opencode' },
    ]);
    const hundred = viewCommands(
      Array.from({ length: 100 }, (_, index) => ({ name: `c${String(index)}` })),
      t,
    );
    expect(hundred).toHaveLength(107);
    expect(viewCommands([{ name: 'new' }], t).filter((one) => one.name === 'new')).toEqual([
      expect.objectContaining({ source: 'client' }),
      { name: 'new', source: 'opencode' },
    ]);
  });

  it('lists a name of 200 characters and of MAX_LISTED_COMMAND_NAME, not a longer one (it can only be typed)', () => {
    const names = ['a'.repeat(200), 'b'.repeat(MAX_LISTED_COMMAND_NAME), 'c'.repeat(10_000)];
    expect(
      viewCommands(
        names.map((name) => ({ name })),
        t,
      )
        .slice(7)
        .map((one) => one.name),
    ).toEqual(names.slice(0, 2));
  });
});

describe('AllowedCommands (#170): the custom commands allowed in this workspace', () => {
  let saved: unknown;
  const persist = {
    load: () => saved,
    save: (digests: readonly string[]) => {
      saved = [...digests];
    },
  };

  beforeEach(() => {
    saved = undefined;
  });

  it('allows nothing at first, and keeps a yes as a SHA-256 of the name, not the name', () => {
    const allowed = new AllowedCommands(persist, sha256);
    expect(allowed.allowed('review')).toBe(false);
    allowed.allow('review');
    expect(allowed.allowed('review')).toBe(true);
    expect(allowed.allowed('init')).toBe(false);
    expect(saved).toEqual([sha256('review')]);
    expect(JSON.stringify(saved)).not.toContain('review');
    // Another window of the workspace reads it.
    expect(new AllowedCommands(persist, sha256).allowed('review')).toBe(true);
  });

  it('keeps a name of 10,000 characters in 64, and n names each once, the newest last', () => {
    const allowed = new AllowedCommands(persist, sha256);
    const long = 'x'.repeat(10_000);
    allowed.allow(long);
    allowed.allow('a');
    allowed.allow(long);
    expect(saved).toEqual([sha256('a'), sha256(long)]);
    expect((saved as string[]).every((digest) => digest.length === 64)).toBe(true);
  });

  it('keeps at most MAX_ALLOWED_COMMANDS, dropping the oldest', () => {
    const allowed = new AllowedCommands(persist, sha256);
    for (let index = 0; index <= MAX_ALLOWED_COMMANDS; index++) allowed.allow(`c${String(index)}`);
    expect(saved).toHaveLength(MAX_ALLOWED_COMMANDS);
    expect(allowed.allowed('c0')).toBe(false);
    expect(allowed.allowed(`c${String(MAX_ALLOWED_COMMANDS)}`)).toBe(true);
  });

  it('reads only digests from the workspace state: anything else counts for nothing', () => {
    saved = [sha256('ok'), 'review', 7, null, sha256('also').toUpperCase()];
    const allowed = new AllowedCommands(persist, sha256);
    expect(allowed.allowed('ok')).toBe(true);
    expect(allowed.allowed('review')).toBe(false);
    expect(allowed.allowed('also')).toBe(false);
    saved = { review: true };
    expect(new AllowedCommands(persist, sha256).allowed('review')).toBe(false);
  });

  it('counts and clears 0, 1 and MAX_ALLOWED_COMMANDS answers (the reset)', () => {
    const allowed = new AllowedCommands(persist, sha256);
    expect(allowed.size).toBe(0);
    allowed.clear();
    expect(saved).toEqual([]);
    allowed.allow('one');
    expect(allowed.size).toBe(1);
    for (let index = 0; index < MAX_ALLOWED_COMMANDS; index++) allowed.allow(`c${String(index)}`);
    expect(allowed.size).toBe(MAX_ALLOWED_COMMANDS);
    allowed.clear();
    expect(allowed.size).toBe(0);
    expect(allowed.allowed('c1')).toBe(false);
    expect(saved).toEqual([]);
    expect(new AllowedCommands(persist, sha256).size).toBe(0);
  });

  it('keeps no copy: two instances on one state see each other, a clear is not written back (round 3)', () => {
    const one = new AllowedCommands(persist, sha256);
    const two = new AllowedCommands(persist, sha256);
    one.allow('a');
    two.allow('b');
    expect(one.allowed('b')).toBe(true);
    expect(saved).toEqual([sha256('a'), sha256('b')]);
    one.clear();
    expect(two.allowed('a')).toBe(false);
    expect(two.size).toBe(0);
    two.allow('c');
    expect(saved).toEqual([sha256('c')]);
  });
});
