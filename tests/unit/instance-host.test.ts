// The VS Code side (host.ts) with a stand-in `vscode` (vscode-mock.ts) and the fake `opencode`:
// redaction in the channels and Notifications (SPEC-PLAT-04, SPEC-INST-13), what reaches which
// channel, and deactivate() during a start (SPEC-INST-05).
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { SETTINGS } from '../../src/ids';
import { InstanceHost } from '../../src/instance/host';
import { mock, Uri } from './vscode-mock';

const FAKE = join(import.meta.dirname, 'fixtures', 'fake-opencode.mjs');

let root: string;
let host: InstanceHost | undefined;

/** A Memento in memory. */
function memento(): vscode.Memento {
  const state = new Map<string, unknown>();
  return {
    keys: () => [...state.keys()],
    get: <T>(key: string, defaultValue?: T) =>
      state.has(key) ? (state.get(key) as T) : defaultValue,
    update: (key: string, value: unknown) => {
      state.set(key, value);
      return Promise.resolve();
    },
  };
}

function context(): vscode.ExtensionContext {
  return {
    storageUri: Uri.file(join(root, 'storage')),
    globalStorageUri: Uri.file(join(root, 'global')),
    extensionUri: Uri.file(root),
    globalState: memento(),
    workspaceState: memento(),
    subscriptions: [],
  } as unknown as vscode.ExtensionContext;
}

function createHost(): InstanceHost {
  host = new InstanceHost(context());
  return host;
}

async function until(what: string, condition: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`not within ${String(ms)} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

interface FakeRecord {
  args: string[];
  pid: number;
  env: Record<string, string>;
}

/** What the fake recorded for its run with `first` as first argument (`serve`, `--version`). */
async function recorded(file: string, first = 'serve'): Promise<FakeRecord> {
  const read = () =>
    existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as FakeRecord) : undefined;
  await until(`the fake ran ${first}`, () => read()?.args[0] === first);
  const found = read();
  if (!found) throw new Error('no record');
  return found;
}

/** Whether a process exists and is no zombie. */
function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return false;
  }
}

/** Every channel line and Notification text so far. */
const everything = () =>
  [
    ...[...mock.channels.values()].flatMap((channel) => channel.lines),
    ...mock.notifications.map((notification) => notification.message),
  ].join('\n');

beforeEach(() => {
  mock.reset();
  root = mkdtempSync(join(tmpdir(), 'opencode-host-'));
  mock.settings.set(SETTINGS.binaryPath, FAKE);
});

afterEach(async () => {
  await host?.dispose();
  host = undefined;
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('password redaction (SPEC-PLAT-04, SPEC-INST-13)', () => {
  it('redacts the password in server lines, and in the logs of a crash after the instance ended', async () => {
    vi.stubEnv('FAKE_LEAK', '1');
    const instance = await createHost().ensureInstance();
    if (!instance) throw new Error('no instance');
    await until(
      'both leak lines reached "OpenCode Server"',
      () => mock.text('OpenCode Server').split('leak [REDACTED]').length === 3,
    );
    process.kill(instance.pid ?? 0, 'SIGKILL');
    await instance.exited;
    await until('the crash is logged', () => mock.text('OpenCode').includes('exited unexpectedly'));
    expect(everything()).not.toContain(instance.password);
  });

  it('redacts the password in the Notification of a start failure, with the last server lines', async () => {
    const record = join(root, 'record.json');
    vi.stubEnv('FAKE_LEAK', '1');
    vi.stubEnv('FAKE_SERVE_MODE', 'exit');
    vi.stubEnv('FAKE_RECORD', record);
    expect(await createHost().ensureInstance()).toBeUndefined();
    const password = (await recorded(record)).env.OPENCODE_PASSWORD ?? '';
    expect(password.length).toBeGreaterThan(20);
    await until('the Notification', () => mock.notifications.some(({ kind }) => kind === 'error'));
    const notification = mock.notifications.find(({ kind }) => kind === 'error');
    expect(notification?.message).toMatch(/^OpenCode exited while starting \(3\)\.\nLast lines/);
    expect(notification?.message).toContain('leak [REDACTED]');
    expect(notification?.items).toEqual(['Show log', 'Retry']);
    expect(everything()).not.toContain(password);
  });
});

describe('what reaches the "OpenCode" channel (SPEC-PLAT-04 AC-1)', () => {
  it('at trace, server output such as "secret plan" stays in "OpenCode Server", also on a crash', async () => {
    mock.logLevel = 1;
    const record = join(root, 'record.json');
    vi.stubEnv('FAKE_STDERR_TEXT', 'prompt text: secret plan');
    vi.stubEnv('FAKE_RECORD', record);
    const instance = await createHost().ensureInstance();
    if (!instance) throw new Error('no instance');
    expect((await recorded(record)).env.OPENCODE_LOG_LEVEL).toBe('DEBUG');
    await until('the line reached "OpenCode Server"', () =>
      mock.text('OpenCode Server').includes('secret plan'),
    );
    process.kill(instance.pid ?? 0, 'SIGKILL');
    await until('the crash is logged', () => mock.text('OpenCode').includes('exited unexpectedly'));
    expect(mock.text('OpenCode')).toContain('Instance state: running');
    expect(mock.text('OpenCode')).not.toContain('secret plan');
  });

  it('on a start failure, the reason goes to "OpenCode", the server lines do not', async () => {
    mock.logLevel = 1;
    vi.stubEnv('FAKE_STDERR_TEXT', 'prompt text: secret plan');
    vi.stubEnv('FAKE_SERVE_MODE', 'exit');
    await createHost().ensureInstance();
    await until('the failure is logged', () =>
      mock.text('OpenCode').includes('OpenCode exited while starting (3).'),
    );
    expect(mock.text('OpenCode')).not.toContain('secret plan');
    expect(mock.text('OpenCode')).not.toContain('starting line');
    expect(mock.text('OpenCode Server')).toContain('secret plan');
  });
});

describe('deactivate during a start (SPEC-INST-05)', () => {
  it('Starting: aborts the start, waits for it, and leaves no process', async () => {
    const record = join(root, 'record.json');
    vi.stubEnv('FAKE_SERVE_MODE', 'silent');
    vi.stubEnv('FAKE_RECORD', record);
    const current = createHost();
    const starting = current.ensureInstance();
    const { pid } = await recorded(record);
    expect(alive(pid)).toBe(true);
    const begin = Date.now();
    await current.dispose();
    host = undefined;
    expect(Date.now() - begin).toBeLessThan(3000);
    expect(alive(pid)).toBe(false);
    expect(await starting).toBeUndefined();
    expect(mock.notifications).toEqual([]);
  });

  it('Checking: aborts `--version` and starts nothing', async () => {
    const record = join(root, 'record.json');
    vi.stubEnv('FAKE_VERSION_MODE', 'hang');
    vi.stubEnv('FAKE_RECORD', record);
    const current = createHost();
    const starting = current.ensureInstance();
    const { pid } = await recorded(record, '--version');
    expect(current.manager.state).toBe('checking');
    const begin = Date.now();
    await current.dispose();
    host = undefined;
    expect(Date.now() - begin).toBeLessThan(3000);
    await until('--version is gone', () => !alive(pid));
    expect(await starting).toBeUndefined();
    expect(current.manager.state).toBe('stopped');
    expect(mock.notifications).toEqual([]);
  });
});

describe('the login terminal (OS-5, SPEC-CFG-09)', () => {
  const login = () => {
    const run = mock.commands.get('opencode.auth.login');
    if (!run) throw new Error('opencode.auth.login is not registered');
    return run();
  };

  it('runs the binary against this instance with the password in its environment only', async () => {
    const instance = createHost();
    await login();
    expect(mock.terminals).toHaveLength(1);
    const options = mock.terminals[0]?.options as {
      shellPath: string;
      shellArgs: string[];
      env: Record<string, string>;
    };
    const running = await instance.ensureInstance();
    expect(options.shellPath).toBe(FAKE);
    expect(options.shellArgs).toEqual(['auth', 'login', '--server', running?.url]);
    expect(options.env).toEqual({ OPENCODE_PASSWORD: running?.password });
    expect(options.shellArgs.join(' ')).not.toContain(running?.password ?? 'x');
    expect(mock.terminals[0]?.shown).toBe(1);
  });

  it('starts a Windows .cmd shim through cmd.exe with one quoted command line, never as the shell (issue #155)', async () => {
    const instance = createHost();
    const running = await instance.ensureInstance();
    const shimPath = "C:\\a&b^c!d (e);f,g=h 'i' Größe 日本語\\opencode.cmd";
    vi.spyOn(instance.manager, 'checkedBinary', 'get').mockReturnValue({
      path: shimPath,
      shell: true,
      version: '2.4.3',
      verdict: 'supported',
    });
    await login();
    const options = mock.terminals[0]?.options as {
      shellPath: string;
      shellArgs: string;
      env: Record<string, string>;
    };
    expect(options.shellPath).toMatch(/\\System32\\cmd\.exe$/);
    expect(options.shellPath).not.toContain('opencode');
    expect(options.shellArgs).toBe(
      `/d /s /v:off /c ""${shimPath}" auth login --server ${running?.url ?? 'x'}"`,
    );
    expect(options.shellArgs).not.toContain(running?.password ?? 'x');
    expect(options.env).toEqual({ OPENCODE_PASSWORD: running?.password });
  });

  it('opens no terminal and says so when a .cmd path cannot be quoted', async () => {
    const instance = createHost();
    await instance.ensureInstance();
    vi.spyOn(instance.manager, 'checkedBinary', 'get').mockReturnValue({
      path: 'C:\\100%\\opencode.cmd',
      shell: true,
      version: '2.4.3',
      verdict: 'supported',
    });
    await login();
    expect(mock.terminals).toEqual([]);
    const error = mock.notifications.find(({ kind }) => kind === 'error');
    expect(error?.message).toMatch(/^The login terminal cannot start: .*cannot be quoted/);
    expect(mock.text('OpenCode')).toContain('The login terminal cannot start');
  });

  it('reads the providers again when the login terminal closes, once, and for no other terminal', async () => {
    const refresh = vi.spyOn(createHost().providers, 'refresh');
    await login();
    const terminal = mock.terminals[0];
    if (!terminal) throw new Error('no terminal');
    mock.closeTerminal({ options: {}, shown: 0, show: () => undefined });
    expect(refresh).not.toHaveBeenCalled();
    mock.closeTerminal(terminal);
    expect(refresh).toHaveBeenCalledTimes(1);
    mock.closeTerminal(terminal);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('opens no terminal, and listens for none, when the instance does not start', async () => {
    mock.trusted = false;
    const refresh = vi.spyOn(createHost().providers, 'refresh');
    await login();
    expect(mock.terminals).toEqual([]);
    mock.closeTerminal({ options: {}, shown: 0, show: () => undefined });
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('the MCP login terminal (Q7(a), SPEC-CFG-08)', () => {
  type Options = {
    shellPath: string;
    shellArgs: string[] | string;
    env: Record<string, string>;
    cwd: string;
    name: string;
    isTransient: boolean;
  };
  const options = (): Options => {
    const terminal = mock.terminals[0];
    if (!terminal) throw new Error('no terminal');
    return terminal.options as Options;
  };

  it('runs `mcp auth --server <url> -- <name>` with the password in the environment only, in the session root', async () => {
    const instance = createHost();
    const running = await instance.ensureInstance();
    instance.mcpLogin('docs');
    expect(mock.terminals).toHaveLength(1);
    expect(options().shellPath).toBe(FAKE);
    expect(options().shellArgs).toEqual(['mcp', 'auth', '--server', running?.url, '--', 'docs']);
    expect(options().env).toEqual({ OPENCODE_PASSWORD: running?.password });
    expect(options().cwd).toBe(instance.rootFolder());
    expect(options().isTransient).toBe(true);
    expect(options().name).toBe('OpenCode MCP Login');
    expect(mock.terminals[0]?.shown).toBe(1);
    // No password in the arguments and none in the log; the log names no server.
    expect(JSON.stringify(options().shellArgs)).not.toContain(running?.password ?? 'x');
    const log = mock.text('OpenCode');
    expect(log).toContain('Opened the MCP login terminal');
    expect(log).not.toContain(running?.password ?? 'x');
    expect(log).not.toContain('docs');
  });

  it('passes a name with spaces, quotes, ";", "$()" and the like as exactly one argument, to no shell', async () => {
    const instance = createHost();
    const running = await instance.ensureInstance();
    const names = [
      'my server',
      "it's",
      'say "hi"',
      'a;b',
      'a && b | c > d',
      '$(touch /tmp/x)',
      '`id`',
      '$HOME ${HOME} %PATH% !x',
      'a\\b',
      'ünï 日本語',
      ' ',
      'x'.repeat(256),
      // After `--` a name that starts with `-` is a name (checked against OpenCode 2.4.1, 2.4.6, 2.5.1).
      '-h',
      '--help',
      '--server',
      '--',
      '-x y',
    ];
    for (const [index, name] of names.entries()) {
      instance.mcpLogin(name);
      const terminal = mock.terminals[index]?.options as Options | undefined;
      expect(terminal?.shellPath, name).toBe(FAKE);
      expect(terminal?.shellArgs, name).toEqual([
        'mcp',
        'auth',
        '--server',
        running?.url,
        '--',
        name,
      ]);
      expect(terminal?.env, name).toEqual({ OPENCODE_PASSWORD: running?.password });
    }
    expect(mock.terminals).toHaveLength(names.length);
  });

  it('takes no empty name, no control character and no name that is too long', async () => {
    const instance = createHost();
    await instance.ensureInstance();
    for (const name of ['', 'a\nb', 'a\u0000b', 'a\tb', 'x'.repeat(257)]) {
      expect(instance.mcpLoginAccepts(name), JSON.stringify(name)).toBe(false);
      instance.mcpLogin(name);
    }
    expect(mock.terminals).toEqual([]);
  });

  it('on Windows a .cmd shim gets one quoted command line, the name quoted; one that cannot be quoted opens no terminal', async () => {
    const instance = createHost();
    const running = await instance.ensureInstance();
    const shimPath = 'C:\\tools\\opencode.cmd';
    vi.spyOn(instance.manager, 'checkedBinary', 'get').mockReturnValue({
      path: shimPath,
      shell: true,
      version: '2.4.3',
      verdict: 'supported',
    });
    expect(instance.mcpLoginAccepts('my server;$(x)')).toBe(true);
    instance.mcpLogin('my server;$(x)');
    expect(options().shellPath).toMatch(/\\System32\\cmd\.exe$/);
    expect(options().shellArgs).toBe(
      `/d /s /v:off /c ""${shimPath}" mcp auth --server ${running?.url ?? 'x'} -- "my server;$(x)""`,
    );
    expect(options().env).toEqual({ OPENCODE_PASSWORD: running?.password });
    expect(String(options().shellArgs)).not.toContain(running?.password ?? 'x');
    // What `cmdQuote` and `terminalLaunch` cannot take: `"`, `%`, `!`, `${` and a trailing `\`.
    const unquotable = ['say "hi"', '100%', 'x!y', '${HOME}', 'a\\'];
    for (const name of unquotable) {
      expect(instance.mcpLoginAccepts(name), name).toBe(false);
      instance.mcpLogin(name);
    }
    expect(mock.terminals).toHaveLength(1);
    // The message and the log say why, in general words: the text of the error quotes the name.
    const errors = mock.notifications.filter(({ kind }) => kind === 'error');
    expect(errors.map(({ message }) => message)).toEqual(
      unquotable.map(
        () =>
          'The login terminal cannot start: The command line cannot be quoted for the Windows shell.',
      ),
    );
    const everything = `${JSON.stringify(mock.notifications)}\n${mock.text('OpenCode')}`;
    for (const name of unquotable) expect(everything, name).not.toContain(name);
    expect(mock.text('OpenCode')).toContain('The login terminal cannot start');
  });

  it('is not available while the instance does not run: no terminal, a message, nothing started', () => {
    const instance = createHost();
    expect(instance.manager.instance).toBeUndefined();
    instance.mcpLogin('docs');
    expect(mock.terminals).toEqual([]);
    expect(instance.manager.instance).toBeUndefined();
    expect(instance.manager.state).toBe('idle');
    expect(mock.notifications.map(({ kind, message }) => [kind, message])).toEqual([
      ['info', 'OpenCode is not running.'],
    ]);
    expect(instance.mcpLoginAccepts('docs')).toBe(false);
  });

  it('keeps one close listener per open terminal: it is gone with its terminal', async () => {
    const instance = createHost();
    await instance.ensureInstance();
    const listeners = () => (instance as unknown as { disposables: unknown[] }).disposables.length;
    const before = listeners();
    instance.mcpLogin('a');
    instance.mcpLogin('b');
    expect(listeners()).toBe(before + 2);
    const [first, second] = mock.terminals;
    if (!first || !second) throw new Error('two terminals expected');
    mock.closeTerminal(first);
    expect(listeners()).toBe(before + 1);
    mock.closeTerminal(second);
    expect(listeners()).toBe(before);
    // 50 logins in a row, each closed: nothing piles up.
    for (let index = 0; index < 50; index++) {
      instance.mcpLogin(`s${String(index)}`);
      const terminal = mock.terminals.at(-1);
      if (terminal) mock.closeTerminal(terminal);
    }
    expect(listeners()).toBe(before);
  });

  it('reads the servers again when the terminal closes, once, and for no other terminal', async () => {
    const instance = createHost();
    await instance.ensureInstance();
    const refresh = vi.spyOn(instance.mcp, 'refresh');
    const providers = vi.spyOn(instance.providers, 'refresh');
    instance.mcpLogin('docs');
    const terminal = mock.terminals[0];
    if (!terminal) throw new Error('no terminal');
    mock.closeTerminal({ options: {}, shown: 0, show: () => undefined });
    expect(refresh).not.toHaveBeenCalled();
    mock.closeTerminal(terminal);
    expect(refresh).toHaveBeenCalledTimes(1);
    mock.closeTerminal(terminal);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(providers).not.toHaveBeenCalled();
  });
});

describe('Stop Server and Restart Server (SPEC-INST-08)', () => {
  /** `count` sessions, the first `working` of them working (server status `busy`). */
  function sessions(current: InstanceHost, count: number, working: number): void {
    const ids = Array.from({ length: count }, (_, index) => `ses_${String(index)}`);
    current.store.applySnapshot({
      sessions: ids.map((id) => ({ id, time: { created: 1, updated: 1 } })),
      active: Object.fromEntries(ids.slice(0, working).map((id) => [id, { type: 'running' }])),
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
  }
  const run = (command: string) => {
    const handler = mock.commands.get(command);
    if (!handler) throw new Error(`${command} is not registered`);
    return handler();
  };

  // SPEC-INST-08 AC-1
  it('0 working: no question, the server stops or restarts at once', async () => {
    const current = createHost();
    sessions(current, 3, 0);
    const stop = vi.spyOn(current.manager, 'stop').mockResolvedValue();
    const restart = vi.spyOn(current.manager, 'restart').mockResolvedValue(undefined);
    await run('opencode.instance.stop');
    await run('opencode.instance.restart');
    expect(mock.notifications).toEqual([]);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('1, 2 and 200 working: a modal names the count; Cancel does nothing, the button goes on', async () => {
    const current = createHost();
    const stop = vi.spyOn(current.manager, 'stop').mockResolvedValue();
    const restart = vi.spyOn(current.manager, 'restart').mockResolvedValue(undefined);
    sessions(current, 1, 1);
    await run('opencode.instance.stop');
    expect(mock.notifications).toEqual([
      {
        kind: 'warning',
        message: '1 session is working. Stop and cancel its work?',
        items: [{ modal: true }, 'Stop'],
      },
    ]);
    expect(stop).not.toHaveBeenCalled();
    mock.answer = (_message, items) => items.at(-1);
    sessions(current, 3, 2);
    await run('opencode.instance.restart');
    expect(mock.notifications.at(-1)).toEqual({
      kind: 'warning',
      message: '2 sessions are working. Stop and cancel their work?',
      items: [{ modal: true }, 'Restart'],
    });
    expect(restart).toHaveBeenCalledTimes(1);
    sessions(current, 200, 200);
    await run('opencode.instance.stop');
    expect(mock.notifications.at(-1)?.message).toBe(
      '200 sessions are working. Stop and cancel their work?',
    );
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('a second Stop while one is under way asks nothing and joins it', async () => {
    const current = createHost();
    sessions(current, 2, 2);
    vi.spyOn(current.manager, 'isStopping', 'get').mockReturnValue(true);
    const stop = vi.spyOn(current.manager, 'stop').mockResolvedValue();
    await run('opencode.instance.stop');
    expect(mock.notifications).toEqual([]);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('really ends the process, and a use starts a new one', async () => {
    const current = createHost();
    const instance = await current.ensureInstance();
    if (!instance?.pid) throw new Error('no instance');
    await run('opencode.instance.stop');
    expect(alive(instance.pid)).toBe(false);
    expect(current.manager.state).toBe('stopped');
    expect(mock.text('OpenCode')).not.toContain('exited unexpectedly');
    const next = await current.ensureInstance();
    expect(next?.pid).not.toBe(instance.pid);
    await run('opencode.instance.restart');
    await until('the restarted instance runs', () => current.manager.state === 'running');
    expect(alive(next?.pid ?? 0)).toBe(false);
    expect(current.manager.instance?.pid).not.toBe(next?.pid);
  });
});

describe('interrupted sessions in the host (SPEC-INST-07, -08)', () => {
  it('a window without a folder (no workspace storage) detects nothing; with one it does', () => {
    expect(createHost().recovery.detects).toBe(true);
    const empty = { ...context(), storageUri: undefined } as unknown as vscode.ExtensionContext;
    const other = new InstanceHost(empty);
    try {
      expect(other.recovery.detects).toBe(false);
    } finally {
      void other.dispose();
    }
  });

  it('deactivate writes the running set before the instance ends', async () => {
    const current = createHost();
    const order: string[] = [];
    const recovery = vi.spyOn(current.recovery, 'dispose');
    const manager = vi.spyOn(current.manager, 'dispose');
    recovery.mockImplementation(() => {
      order.push('recovery');
      return Promise.resolve();
    });
    manager.mockImplementation(() => {
      order.push('manager');
      return Promise.resolve();
    });
    await current.dispose();
    host = undefined;
    expect(order).toEqual(['recovery', 'manager']);
    recovery.mockRestore();
    manager.mockRestore();
    await current.manager.dispose();
    await current.recovery.dispose();
  });
});
