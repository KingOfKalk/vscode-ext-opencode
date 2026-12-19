// SPEC-CFG-08: what `cleanError` takes out of the error text of an MCP server before the Status view
// shows it: the arguments of a command that was not found (a secret after `--token` has no `=` for
// a pattern to hold on to), the path and query of an invalid URL, and the home folder.
import { describe, expect, it } from 'vitest';
import { cleanError, ERROR_LENGTH } from '../../src/status/errorText';

/** A home folder that is in no text below, so only the rule under test acts. */
const HOME = '/home/nobody-here';
const clean = (text: string, max = ERROR_LENGTH, home = HOME) => cleanError(text, max, home);

describe('cleanError: the arguments of a command that was not found', () => {
  it('0 arguments: the command stays as it is', () => {
    expect(clean('NotFound: ChildProcess.spawn (uvx)')).toBe('NotFound: ChildProcess.spawn (uvx)');
    expect(clean('NotFound: ChildProcess.spawn (/opt/bin/server )')).toBe(
      'NotFound: ChildProcess.spawn (/opt/bin/server)',
    );
  });

  it('1 argument', () => {
    expect(clean('NotFound: ChildProcess.spawn (uvx s3cr3t-looking-arg)')).toBe(
      'NotFound: ChildProcess.spawn (uvx …)',
    );
  });

  it('many arguments, with the flag styles that have no "=": --token, --api-key, -k, a bare value', () => {
    const secret = '9f8e7d6c5b4a39281706f5e4d3c2b1a0';
    for (const args of [
      `mcp-server-foo --token ${secret}`,
      `--api-key ${secret}`,
      `-k ${secret}`,
      `--flag a -k ${secret} --other b c d`,
      `${secret}`,
    ]) {
      const text = `NotFound: ChildProcess.spawn (uvx ${args})`;
      const out = clean(text);
      expect(out, text).toBe('NotFound: ChildProcess.spawn (uvx …)');
      expect(out).not.toContain(secret);
    }
  });

  it('with "=" and a URL as the argument too', () => {
    expect(
      clean(
        'NotFound: ChildProcess.spawn (npx mcp-remote https://h.test/sse?token=abcdefgh12345 )',
      ),
    ).toBe('NotFound: ChildProcess.spawn (npx …)');
    expect(clean('NotFound: ChildProcess.spawn (srv --api-key=topsecretvalue1)')).toBe(
      'NotFound: ChildProcess.spawn (srv …)',
    );
  });

  it('an argument with a closing parenthesis, a text that was cut, and the text around it', () => {
    expect(clean('NotFound: ChildProcess.spawn (srv --x "a) b" --token zzzzzzzzzz)')).toBe(
      'NotFound: ChildProcess.spawn (srv …)',
    );
    expect(clean('NotFound: ChildProcess.spawn (srv --token zzzzzzzzzz')).toBe(
      'NotFound: ChildProcess.spawn (srv …)',
    );
    // What is after the arguments goes with them: the message ends with the command.
    expect(
      clean('first line\nNotFound: ChildProcess.spawn (srv --token zzzzzzzzzz)\nnext line'),
    ).toBe('first line\nNotFound: ChildProcess.spawn (srv …)');
  });

  it('an argument that spans lines leaks nothing after the first line', () => {
    const text =
      'NotFound: ChildProcess.spawn (srv --a "x\n--token abcdefghij1234\nmore" --b c)\ntail abcdefghij1234';
    const out = clean(text);
    expect(out).toBe('NotFound: ChildProcess.spawn (srv …)');
    expect(out).not.toContain('abcdefghij1234');
    // A command with no argument keeps what follows it.
    expect(clean('NotFound: ChildProcess.spawn (uvx) and more')).toBe(
      'NotFound: ChildProcess.spawn (uvx) and more',
    );
  });

  it('an error without that shape is left as it is, and doing it twice changes nothing', () => {
    const text = 'Connection closed: MCP server process exited with code 1: boom';
    expect(clean(text)).toBe(text);
    const once = clean('NotFound: ChildProcess.spawn (uvx a --token b)');
    expect(clean(once)).toBe(once);
  });
});

describe('cleanError: the URL of an invalid server', () => {
  it('keeps the scheme, the host and the port, nothing after them', () => {
    const cases: [string, string][] = [
      ['https://h.test/sse/9f8e7d6c5b4a39281706f5e4d3c2b1a0', 'https://h.test'],
      ['https://h.test:8443/mcp?token=abcdefgh12345&x=1#frag', 'https://h.test:8443'],
      ['https://user:hunter2pass@h.test/mcp', 'https://h.test'],
      ['https://onlyuser@h.test:9/', 'https://h.test:9'],
      ['http://localhost', 'http://localhost'],
      ['https://h.test?token=abcdefgh12345', 'https://h.test'],
    ];
    for (const [url, shown] of cases) {
      const out = clean(`Invalid MCP server URL: ${url}`);
      expect(out, url).toBe(`Invalid MCP server URL: ${shown}`);
    }
  });

  it('a value that is no URL is not shown; no value is no change', () => {
    expect(clean('Invalid MCP server URL: not a url at all')).toBe('Invalid MCP server URL: …');
    expect(clean('Invalid MCP server URL: https://h.test/a b c')).toBe(
      'Invalid MCP server URL: https://h.test',
    );
    expect(clean('Invalid MCP server URL: ')).toBe('Invalid MCP server URL: ');
  });

  it('is idempotent', () => {
    const once = clean('Invalid MCP server URL: https://u:p@h.test:8443/a/b?c=d');
    expect(clean(once)).toBe(once);
  });
});

describe('cleanError: stderr stays, redacted and cut', () => {
  it('shows what the process said and redacts a secret in it', () => {
    const out = clean(
      'Connection closed: MCP server process exited with code 3: Error: GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123 rejected',
    );
    expect(out).toContain('exited with code 3');
    expect(out).toContain('rejected');
    expect(out).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123');
  });

  it('50,000 characters of stderr are cut to 500', () => {
    const out = clean(
      `Connection closed: MCP server process exited with code 1: ${'x'.repeat(50_000)}`,
    );
    expect(out.length).toBeLessThanOrEqual(ERROR_LENGTH + 1);
    expect(out.endsWith('…')).toBe(true);
  });
});

describe('cleanError: the home folder is "~"', () => {
  it('replaces it in a path of a command and of stderr', () => {
    expect(
      clean(
        'NotFound: ChildProcess.spawn (/home/alice/.local/bin/uvx)',
        ERROR_LENGTH,
        '/home/alice',
      ),
    ).toBe('NotFound: ChildProcess.spawn (~/.local/bin/uvx)');
    expect(
      clean('Error: ENOENT /home/alice/work/x and /home/alice', ERROR_LENGTH, '/home/alice'),
    ).toBe('Error: ENOENT ~/work/x and ~');
  });

  it('a home that is the start of another folder name is left alone: /home/al and /home/alice', () => {
    expect(clean('at /home/alice/x and /home/al/x and /home/al', ERROR_LENGTH, '/home/al')).toBe(
      'at /home/alice/x and ~/x and ~',
    );
    expect(clean('/home/al-x/y /home/al.d/y /home/al_/y', ERROR_LENGTH, '/home/al')).toBe(
      '/home/al-x/y /home/al.d/y /home/al_/y',
    );
    expect(clean('see /home/al.', ERROR_LENGTH, '/home/al')).toBe('see ~.');
  });

  it('a Windows home, with either slash, JSON-escaped backslashes and any case of the drive path', () => {
    const home = String.raw`C:\Users\Alice`;
    expect(clean(String.raw`spawn C:\Users\Alice\bin\uvx.exe failed`, ERROR_LENGTH, home)).toBe(
      String.raw`spawn ~\bin\uvx.exe failed`,
    );
    expect(clean('spawn C:/Users/Alice/bin/uvx.exe failed', ERROR_LENGTH, home)).toBe(
      'spawn ~/bin/uvx.exe failed',
    );
    expect(clean(String.raw`"path":"C:\\Users\\Alice\\bin"`, ERROR_LENGTH, home)).toBe(
      String.raw`"path":"~\\bin"`,
    );
    expect(clean(String.raw`c:\users\alice\bin`, ERROR_LENGTH, home)).toBe(String.raw`~\bin`);
    expect(clean(String.raw`C:\Users\AliceB\bin`, ERROR_LENGTH, home)).toBe(
      String.raw`C:\Users\AliceB\bin`,
    );
  });

  it('a home that would match everything or nothing is ignored; regex characters in a home are plain', () => {
    expect(clean('/etc/x /home/a', ERROR_LENGTH, '/')).toBe('/etc/x /home/a');
    expect(clean('/etc/x /home/a', ERROR_LENGTH, '')).toBe('/etc/x /home/a');
    expect(clean('/home/a.b+c/x /home/aXb+c/x', ERROR_LENGTH, '/home/a.b+c')).toBe(
      '~/x /home/aXb+c/x',
    );
  });

  it('is applied before the cut: a path across the cut is not half shown', () => {
    const text = `${'a'.repeat(480)} /home/alice/very/long/path/x`;
    const out = clean(text, 500, '/home/alice');
    expect(out).toBe(`${'a'.repeat(480)} ~/very/long/path/x`);
  });
});
