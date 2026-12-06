// SPEC-INST-01: a Windows `.cmd` shim starts through `cmd.exe /d /s /v:off /c "..."` with every
// word quoted, not through `shell: true` plus args (Node's DEP0190). cmd.exe itself runs only in
// the `Lifecycle (windows)` job; here the command line is checked as text.
import { describe, expect, it } from 'vitest';
import {
  CMD_LINE_LIMIT,
  type Command,
  cmdQuote,
  launchCommand,
  runVersion,
  terminalLaunch,
  windowsShell,
} from '../../src/instance/binary';
import { SERVE_ARGS } from '../../src/instance/process';

const SYSTEM_CMD = 'D:\\Win\\System32\\cmd.exe';
const ENV = { SystemRoot: 'D:\\Win' };
const shim = (path: string): Command => ({ path, shell: true });

/** The command line `cmd.exe` is given (the last argument), checked to be one quoted line. */
function line(path: string, args: readonly string[]): string {
  const launch = launchCommand(shim(path), args, ENV);
  expect(launch.file).toBe(SYSTEM_CMD);
  expect(launch.windowsVerbatimArguments).toBe(true);
  expect(launch.args.slice(0, 4)).toEqual(['/d', '/s', '/v:off', '/c']);
  expect(launch.args).toHaveLength(5);
  return launch.args[4] ?? '';
}

/** What is left of a command line when everything inside double quotes is removed. */
function outsideQuotes(text: string): string {
  return text.replace(/"[^"]*"/g, '');
}

/** What `cmd.exe` would read as syntax outside quotes. */
const SYNTAX = /[&|<>^()!%"]/;

describe('cmdQuote', () => {
  it('leaves a plain word as it is, and quotes anything else', () => {
    expect(cmdQuote('--stdio')).toBe('--stdio');
    expect(cmdQuote('http://127.0.0.1:1234')).toBe('http://127.0.0.1:1234');
    expect(cmdQuote('0')).toBe('0');
    expect(cmdQuote('')).toBe('""');
    expect(cmdQuote('a b')).toBe('"a b"');
    expect(cmdQuote('a=b')).toBe('"a=b"');
    expect(cmdQuote('--stdio', 'path')).toBe('"--stdio"');
  });

  it.each(['&', '|', '<', '>', '^', '(', ')', ';', ',', '=', "'", '`', '{', '}', '[', ']'])(
    'quotes %s so cmd.exe reads it as text',
    (char) => {
      expect(cmdQuote(`a${char}b`)).toBe(`"a${char}b"`);
      expect(cmdQuote(char)).toBe(`"${char}"`);
    },
  );

  it('rejects ! in an argument (delayed expansion of a shim), but allows it in the path', () => {
    expect(() => cmdQuote('a!b')).toThrow(/cannot be quoted/);
    expect(() => cmdQuote('!VAR!')).toThrow(/cannot be quoted/);
    expect(cmdQuote('C:\\Users\\Me!\\x.cmd', 'path')).toBe('"C:\\Users\\Me!\\x.cmd"');
  });

  it.each([
    ['percent sign', 'C:\\%PATH%\\x'],
    ['lone percent sign', '100%'],
    ['double quote', 'a"b'],
    ['line feed', 'a\nb'],
    ['carriage return', 'a\rb'],
    ['NUL', 'a\0b'],
    ['trailing backslash', 'C:\\dir\\'],
  ])('rejects a word with a %s', (_name, word) => {
    expect(() => cmdQuote(word)).toThrow(/cannot be quoted/);
    expect(() => cmdQuote(word, 'path')).toThrow(/cannot be quoted/);
  });
});

describe('launchCommand', () => {
  it('starts a native binary directly, with its arguments, without cmd.exe', () => {
    expect(launchCommand({ path: '/opt/oc/opencode', shell: false }, SERVE_ARGS, ENV)).toEqual({
      file: '/opt/oc/opencode',
      args: ['serve', '--stdio', '--port', '0', '--print-logs'],
      windowsVerbatimArguments: false,
    });
    expect(launchCommand({ path: 'C:\\oc dir\\opencode.exe', shell: false }, [], ENV)).toEqual({
      file: 'C:\\oc dir\\opencode.exe',
      args: [],
      windowsVerbatimArguments: false,
    });
  });

  it('runs a .cmd with 0 arguments', () => {
    expect(line('C:\\npm\\opencode.cmd', [])).toBe('""C:\\npm\\opencode.cmd""');
  });

  it('runs a .cmd with 1 argument', () => {
    expect(line('C:\\npm\\opencode.cmd', ['--version'])).toBe(
      '""C:\\npm\\opencode.cmd" --version"',
    );
  });

  it('runs a .cmd with the serve arguments (n)', () => {
    expect(line('C:\\npm\\opencode.cmd', SERVE_ARGS)).toBe(
      '""C:\\npm\\opencode.cmd" serve --stdio --port 0 --print-logs"',
    );
  });

  it('quotes a path with spaces and non-ASCII characters', () => {
    expect(line('C:\\npm global – Größe 日本語\\opencode.cmd', ['--version'])).toBe(
      '""C:\\npm global – Größe 日本語\\opencode.cmd" --version"',
    );
  });

  it('quotes an argument with spaces and non-ASCII characters', () => {
    expect(line('C:\\a\\x.cmd', ['--dir', 'C:\\Mein Ordner\\Größe 日本語'])).toBe(
      '""C:\\a\\x.cmd" --dir "C:\\Mein Ordner\\Größe 日本語""',
    );
  });

  it('quotes an empty argument', () => {
    expect(line('C:\\a\\x.cmd', [''])).toBe('""C:\\a\\x.cmd" """');
  });

  it('keeps ! in a path inside quotes, and rejects it in an argument', () => {
    expect(line('C:\\a!b\\x.cmd', ['--version'])).toBe('""C:\\a!b\\x.cmd" --version"');
    expect(() => launchCommand(shim('C:\\a\\x.cmd'), ['!PATH!'], ENV)).toThrow(/cannot be quoted/);
  });

  it.each(['&', '|', '<', '>', '^', '(', ')', ';', ',', '=', "'"])(
    'keeps %s in a path and in an argument inside quotes',
    (char) => {
      const text = line(`C:\\a${char}b\\x.cmd`, [`one${char}two`, `${char}${char}`]);
      expect(text).toBe(`""C:\\a${char}b\\x.cmd" "one${char}two" "${char}${char}""`);
      // Only the quoting and plain words are outside quotes: nothing cmd.exe could run.
      expect(outsideQuotes(text.slice(1, -1))).not.toMatch(SYNTAX);
    },
  );

  it('never leaves syntax outside quotes, for any combination of metacharacters', () => {
    const odd = '&|<>^();,= a';
    const text = line(`C:\\${odd}!\\x.cmd`, [odd, `--x=${odd}`, `${odd}${odd}`]);
    expect(outsideQuotes(text.slice(1, -1))).not.toMatch(SYNTAX);
    expect(text.startsWith('""C:\\')).toBe(true);
    expect(text.endsWith('"')).toBe(true);
  });

  it.each([
    ['percent sign in the path', 'C:\\%PATH%\\x.cmd', []],
    ['double quote in the path', 'C:\\a"b\\x.cmd', []],
    ['percent sign in an argument', 'C:\\a\\x.cmd', ['%COMSPEC%']],
    ['double quote in an argument', 'C:\\a\\x.cmd', ['a" & calc & "b']],
    ['line feed in an argument', 'C:\\a\\x.cmd', ['a\n& calc']],
  ])('throws for a %s', (_name, path, args) => {
    expect(() => launchCommand(shim(path), args, ENV)).toThrow(/cannot be quoted/);
  });

  it('takes a very long path, up to the cmd.exe limit, and throws beyond it', () => {
    // The line is the path in quotes, ` --version` and the outer quotes: 14 more than the path.
    const ok = `C:\\${'d'.repeat(CMD_LINE_LIMIT - 23)}\\x.cmd`;
    expect(line(ok, ['--version'])).toHaveLength(CMD_LINE_LIMIT);
    const tooLong = `C:\\${'d'.repeat(CMD_LINE_LIMIT - 22)}\\x.cmd`;
    expect(() => launchCommand(shim(tooLong), ['--version'], ENV)).toThrow(/longer than 8191/);
  });

  it('takes 30 arguments, and throws for 1000 that exceed the cmd.exe limit', () => {
    const thirty = Array.from({ length: 30 }, (_, index) => `--arg${String(index)}`);
    expect(line('C:\\a\\x.cmd', thirty)).toBe(`""C:\\a\\x.cmd" ${thirty.join(' ')}"`);
    const thousand = Array.from(
      { length: 1000 },
      (_, index) => `--argument-number-${String(index)}`,
    );
    expect(() => launchCommand(shim('C:\\a\\x.cmd'), thousand, ENV)).toThrow(/longer than 8191/);
  });

  it('takes a very long argument within the limit', () => {
    const long = 'x y'.repeat(2000);
    expect(line('C:\\a\\x.cmd', [long])).toBe(`""C:\\a\\x.cmd" "${long}""`);
  });
});

describe('windowsShell', () => {
  const DEFAULT = 'C:\\Windows\\System32\\cmd.exe';

  it('is System32\\cmd.exe below SystemRoot or windir', () => {
    expect(windowsShell({ SystemRoot: 'D:\\Win' })).toBe('D:\\Win\\System32\\cmd.exe');
    expect(windowsShell({ SYSTEMROOT: 'D:\\Win' })).toBe('D:\\Win\\System32\\cmd.exe');
    expect(windowsShell({ windir: 'E:\\W' })).toBe('E:\\W\\System32\\cmd.exe');
    expect(windowsShell({ SystemRoot: 'D:\\Win', windir: 'E:\\W' })).toBe(
      'D:\\Win\\System32\\cmd.exe',
    );
  });

  it('takes a UNC SystemRoot', () => {
    expect(windowsShell({ SystemRoot: '\\\\server\\share\\Windows' })).toBe(
      '\\\\server\\share\\Windows\\System32\\cmd.exe',
    );
  });

  it('ignores ComSpec, which may name another shell (e.g. TCC) with other syntax', () => {
    expect(windowsShell({ ComSpec: 'C:\\Program Files\\JPSoft\\TCMD\\tcc.exe' })).toBe(DEFAULT);
    expect(
      windowsShell({
        ComSpec: 'C:\\Tools\\tcc.exe',
        COMSPEC: 'C:\\Tools\\tcc.exe',
        SystemRoot: 'D:\\Win',
      }),
    ).toBe('D:\\Win\\System32\\cmd.exe');
  });

  it('falls back to C:\\Windows without a usable SystemRoot, never to a bare cmd.exe', () => {
    expect(windowsShell({})).toBe(DEFAULT);
    expect(windowsShell({ SystemRoot: '' })).toBe(DEFAULT);
    // Root-relative, drive-relative and relative paths all depend on the working directory.
    expect(windowsShell({ SystemRoot: '\\Windows' })).toBe(DEFAULT);
    expect(windowsShell({ SystemRoot: '\\' })).toBe(DEFAULT);
    expect(windowsShell({ SystemRoot: 'C:Windows' })).toBe(DEFAULT);
    expect(windowsShell({ SystemRoot: 'rel\\Windows' })).toBe(DEFAULT);
    expect(windowsShell({ SystemRoot: '.\\Windows' })).toBe(DEFAULT);
    expect(windowsShell({ SystemRoot: '/Windows' })).toBe(DEFAULT);
  });

  it('uses the next usable value when the first is not', () => {
    expect(windowsShell({ SystemRoot: '\\Windows', windir: 'E:\\W' })).toBe(
      'E:\\W\\System32\\cmd.exe',
    );
  });
});

describe('runVersion with a .cmd', () => {
  it('reports a command line that cannot be built as a failed run, not as an exception', async () => {
    const run = await runVersion(shim(`C:\\${'d'.repeat(CMD_LINE_LIMIT)}\\x.cmd`), {});
    expect(run).toEqual({
      ok: false,
      timeout: false,
      detail: expect.stringMatching(/longer than 8191/) as unknown,
    });
  });
});

describe('terminalLaunch (the login terminal, issue #155)', () => {
  const LOGIN = ['auth', 'login', '--server', 'http://127.0.0.1:51234'];

  /** The one string VS Code appends to `shellPath` on Windows: `/d /s /v:off /c "<line>"`. */
  function shellArgs(path: string, args: readonly string[]): string {
    const launch = terminalLaunch(shim(path), args, ENV);
    expect(launch.shellPath).toBe(SYSTEM_CMD);
    expect(typeof launch.shellArgs).toBe('string');
    return launch.shellArgs as string;
  }

  it('starts a native binary as the shell, with the arguments as an array', () => {
    expect(terminalLaunch({ path: '/opt/oc/opencode', shell: false }, LOGIN, ENV)).toEqual({
      shellPath: '/opt/oc/opencode',
      shellArgs: LOGIN,
    });
    expect(terminalLaunch({ path: 'C:\\oc dir\\opencode.exe', shell: false }, [], ENV)).toEqual({
      shellPath: 'C:\\oc dir\\opencode.exe',
      shellArgs: [],
    });
  });

  it('never makes a .cmd or .bat the shell: cmd.exe is, with one quoted command line', () => {
    for (const file of ['opencode.cmd', 'opencode.bat']) {
      const launch = terminalLaunch(shim(`C:\\npm\\${file}`), LOGIN, ENV);
      expect(launch.shellPath).toBe(SYSTEM_CMD);
      expect(launch.shellPath).not.toMatch(/opencode/);
    }
    expect(shellArgs('C:\\npm\\opencode.cmd', LOGIN)).toBe(
      '/d /s /v:off /c ""C:\\npm\\opencode.cmd" auth login --server http://127.0.0.1:51234"',
    );
  });

  it('is the same command line as launchCommand builds for the instance start', () => {
    const launch = launchCommand(shim('C:\\npm\\opencode.cmd'), LOGIN, ENV);
    expect(shellArgs('C:\\npm\\opencode.cmd', LOGIN)).toBe(launch.args.join(' '));
  });

  it('runs a .cmd with 0 arguments', () => {
    expect(shellArgs('C:\\npm\\opencode.cmd', [])).toBe(
      '/d /s /v:off /c ""C:\\npm\\opencode.cmd""',
    );
  });

  it('runs a .cmd with 1 argument', () => {
    expect(shellArgs('C:\\npm\\opencode.cmd', ['auth'])).toBe(
      '/d /s /v:off /c ""C:\\npm\\opencode.cmd" auth"',
    );
  });

  it('runs a .cmd with the instance URL, a loopback origin that stays unquoted', () => {
    expect(shellArgs('C:\\npm\\opencode.cmd', LOGIN)).toContain(
      ' --server http://127.0.0.1:51234"',
    );
  });

  it('quotes a folder with spaces, non-ASCII characters and cmd metacharacters', () => {
    const folder = "C:\\a&b^c!d (e);f,g=h 'i' Größe 日本語";
    const text = shellArgs(`${folder}\\opencode.cmd`, LOGIN);
    expect(text).toBe(
      `/d /s /v:off /c ""${folder}\\opencode.cmd" auth login --server http://127.0.0.1:51234"`,
    );
    // After `/c ` only the quoted path and plain words are outside quotes.
    expect(outsideQuotes(text.slice('/d /s /v:off /c '.length + 1, -1))).not.toMatch(SYNTAX);
  });

  it('takes 30 arguments (n), and throws for 1000 that exceed the cmd.exe limit', () => {
    const thirty = Array.from({ length: 30 }, (_, index) => `--arg${String(index)}`);
    expect(shellArgs('C:\\a\\x.cmd', thirty)).toBe(
      `/d /s /v:off /c ""C:\\a\\x.cmd" ${thirty.join(' ')}"`,
    );
    const thousand = Array.from(
      { length: 1000 },
      (_, index) => `--argument-number-${String(index)}`,
    );
    expect(() => terminalLaunch(shim('C:\\a\\x.cmd'), thousand, ENV)).toThrow(/longer than 8191/);
  });

  it('takes a very long path up to the limit and throws beyond it', () => {
    const args = ['auth', 'login'];
    // The line is the path in quotes, ` auth login` and the outer quotes: 15 more than the path.
    const ok = `C:\\${'d'.repeat(CMD_LINE_LIMIT - 24)}\\x.cmd`;
    expect(shellArgs(ok, args)).toHaveLength('/d /s /v:off /c '.length + CMD_LINE_LIMIT);
    expect(() => terminalLaunch(shim(`${ok}d`), args, ENV)).toThrow(/longer than 8191/);
  });

  it.each([
    ['percent sign in the path', 'C:\\%PATH%\\x.cmd', LOGIN],
    ['double quote in the path', 'C:\\a"b\\x.cmd', LOGIN],
    ['percent sign in an argument', 'C:\\a\\x.cmd', ['%COMSPEC%']],
    ['! in an argument', 'C:\\a\\x.cmd', ['!PATH!']],
    ['double quote in an argument', 'C:\\a\\x.cmd', ['a" & calc & "b']],
    ['trailing backslash in the path', 'C:\\dir\\', []],
  ])('throws for a %s', (_name, path, args) => {
    expect(() => terminalLaunch(shim(path), args, ENV)).toThrow(/cannot be quoted/);
  });

  it('throws for ${ in a .cmd command line, which VS Code would replace, but not for a native binary', () => {
    expect(() => terminalLaunch(shim('C:\\${env:TEMP}\\x.cmd'), LOGIN, ENV)).toThrow(/\$\{/);
    expect(() => terminalLaunch(shim('C:\\a\\x.cmd'), ['${workspaceFolder}'], ENV)).toThrow(/\$\{/);
    expect(terminalLaunch({ path: 'C:\\${a}\\x.exe', shell: false }, LOGIN, ENV).shellPath).toBe(
      'C:\\${a}\\x.exe',
    );
  });

  it('takes the system cmd.exe of the given environment', () => {
    expect(terminalLaunch(shim('C:\\a\\x.cmd'), [], {}).shellPath).toBe(
      'C:\\Windows\\System32\\cmd.exe',
    );
  });
});
