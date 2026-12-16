// NFR-REL-06, SPEC-PLAT-04 (#431): the bug report. The log tails (ring.ts), the path shortening
// (paths.ts), the settings (settings.ts) and the report (report.ts): what may leave the machine,
// and the size limits.
import { describe, expect, it } from 'vitest';
import { pathShortener, shortenPaths, spellings, uriEncoded } from '../../src/diagnostics/paths';
import {
  buildReport,
  fenceFor,
  fitTail,
  logLevelName,
  productName,
  REPORT_MAX_BYTES,
  type ReportFacts,
  type ReportSection,
  remoteKind,
  uiKindName,
  versionOnly,
} from '../../src/diagnostics/report';
import { describeValue, MAX_SETTINGS, settingLines } from '../../src/diagnostics/settings';
import { Logger, type LogSink } from '../../src/log/logger';
import { REDACTED, redact } from '../../src/log/redact';
import {
  cutLine,
  LogRing,
  RING_LINE_CHARS,
  RING_LINES,
  type RingLevel,
  shows,
  teeSink,
} from '../../src/log/ring';
import { basicAuthorization } from '../../src/instance/process';

const PASSWORD = 'k3Y-7vQ_xZ9pLm2nB4cD6eF8gH0jK1lM3oP5qR7sT9u';
const AT = Date.UTC(2026, 11, 16, 10, 0, 0);

const nullSink = (): LogSink & { lines: string[] } => {
  const lines: string[] = [];
  const write = (level: string) => (message: string) => lines.push(`[${level}] ${message}`);
  return {
    lines,
    trace: write('trace'),
    debug: write('debug'),
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
  };
};

const ring = (count: number, text = (i: number) => `line ${String(i)}`) => {
  const made = new LogRing({ now: () => AT });
  for (let i = 1; i <= count; i++) made.push('info', text(i));
  return made;
};

function facts(overrides: Partial<ReportFacts> = {}): ReportFacts {
  const empty = new LogRing();
  return {
    extension: { version: '0.8.0', commit: undefined, dev: false },
    opencode: {
      info: '2.4.3',
      binary: { version: '2.4.3', verdict: 'supported' },
      testedRange: '>=2.4.1 <2.5.0',
    },
    vscode: { version: '1.107.0', appName: 'Visual Studio Code' },
    environment: {
      remoteName: undefined,
      uiKind: 1,
      appHost: 'desktop',
      platform: 'linux',
      release: '6.8.0',
      arch: 'arm64',
      folders: 1,
      trusted: true,
      language: 'en',
      logLevel: 3,
      serverLogLevel: 3,
    },
    settings: [],
    state: {
      instance: 'running',
      failure: undefined,
      lastExit: undefined,
      connection: 'connected',
      providers: 'ok',
      sessions: { main: 2, subagents: 1, running: 1, waiting: 0, heldChanges: 0 },
    },
    logs: {
      extension: { lines: empty.lines(), dropped: 0 },
      server: { lines: empty.lines(), dropped: 0 },
    },
    ...overrides,
  };
}

const identity = (text: string) => text;
const options = {
  reviewLine: 'Review this before you share it. It has no prompts, answers or file contents.',
  shorten: identity,
  redact: identity,
};
const logsOf = (extension: LogRing, server: LogRing): ReportFacts['logs'] => ({
  extension: { lines: extension.lines(), dropped: extension.dropped },
  server: { lines: server.lines(), dropped: server.dropped },
});
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

describe('LogRing (NFR-REL-06)', () => {
  it('keeps 0, 1 and 2,000 lines, oldest first, and drops none', () => {
    expect(ring(0).lines()).toEqual([]);
    expect(ring(1).lines()).toEqual([{ at: AT, level: 'info', text: 'line 1' }]);
    const full = ring(RING_LINES);
    expect(full.lines()).toHaveLength(2_000);
    expect(full.lines()[0]?.text).toBe('line 1');
    expect(full.lines().at(-1)?.text).toBe('line 2000');
    expect(full.dropped).toBe(0);
  });

  it('drops the oldest line of 2,001 and counts it; 10,000 lines keep the last 2,000', () => {
    const over = ring(RING_LINES + 1);
    expect(over.lines()).toHaveLength(2_000);
    expect(over.lines()[0]?.text).toBe('line 2');
    expect(over.lines().at(-1)?.text).toBe('line 2001');
    expect(over.dropped).toBe(1);
    const many = ring(10_000);
    expect(many.lines().map((line) => line.text)).toEqual(
      Array.from({ length: 2_000 }, (_, i) => `line ${String(8_001 + i)}`),
    );
    expect(many.dropped).toBe(8_000);
  });

  it('cuts a line of 100,000 characters at 2,000, with the count of the rest', () => {
    const long = new LogRing();
    long.push('info', 'x'.repeat(100_000));
    const [line] = long.lines();
    expect(line?.text).toBe(`${'x'.repeat(RING_LINE_CHARS)} … [98000 more characters]`);
  });

  it('never cuts a surrogate pair in half', () => {
    const text = `${'a'.repeat(1_999)}😀tail`;
    expect(cutLine(text, 2_000)).toBe(`${'a'.repeat(1_999)} … [6 more characters]`);
  });

  it('keeps each line of a message of several lines (an error with its stack)', () => {
    const lines = new LogRing({ now: () => AT });
    lines.push('error', 'failed\n    at a\r\n    at b');
    expect(lines.lines().map((line) => line.text)).toEqual(['failed', '    at a', '    at b']);
  });

  it('teeSink writes every line to the channel and keeps those the channel shows', () => {
    const sink = nullSink();
    const kept = new LogRing({ now: () => AT });
    let level = 3;
    const tee = teeSink(sink, kept, () => level);
    tee.trace('t');
    tee.debug('d');
    tee.info('i');
    tee.warn('w');
    tee.error('e');
    expect(sink.lines).toEqual(['[trace] t', '[debug] d', '[info] i', '[warn] w', '[error] e']);
    expect(kept.lines().map((line) => line.text)).toEqual(['i', 'w', 'e']);
    level = 0;
    tee.error('off');
    level = 1;
    tee.trace('trace on');
    expect(kept.lines().map((line) => line.text)).toEqual(['i', 'w', 'e', 'trace on']);
  });

  it.each<[number, RingLevel, boolean]>([
    [0, 'error', false],
    [1, 'trace', true],
    [2, 'trace', false],
    [3, 'info', true],
    [4, 'info', false],
    [5, 'error', true],
  ])('a channel at level %i shows %s: %s', (threshold, level, shown) => {
    expect(shows(threshold, level)).toBe(shown);
  });

  it('SPEC-PLAT-04: the Logger redacts before the ring gets the line', () => {
    const kept = new LogRing();
    const logger = new Logger(teeSink(nullSink(), kept, () => 1));
    logger.addSecret(PASSWORD);
    logger.info(`started with ${PASSWORD} and ${basicAuthorization(PASSWORD)}`);
    logger.apiCall('POST', '/api/session/ses_1/prompt?text=secret%20plan', 200, 3);
    const text = kept
      .lines()
      .map((line) => line.text)
      .join('\n');
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toMatch(/secret.plan/);
    expect(text).toContain(REDACTED);
  });
});

describe('shortenPaths (NFR-REL-06)', () => {
  const posix = [
    { path: '/home/alice', label: '~' },
    { path: '/home/alice/work/my project', label: '<workspace>' },
    {
      path: '/home/alice/.config/Code/User/workspaceStorage/abc123/KingOfKalk.vscode-ext-opencode',
      label: '<storage>',
    },
  ];

  it.each([
    ['cwd /home/alice/notes.md', 'cwd ~/notes.md'],
    [
      'Starting OpenCode in /home/alice/work/my project, database x',
      'Starting OpenCode in <workspace>, database x',
    ],
    ['file /home/alice/work/my project/src/a.ts', 'file <workspace>/src/a.ts'],
    ['file:///home/alice/work/my%20project/src/a.ts', 'file://<workspace>/src/a.ts'],
    [
      'db /home/alice/.config/Code/User/workspaceStorage/abc123/KingOfKalk.vscode-ext-opencode/opencode/opencode.db',
      'db <storage>/opencode/opencode.db',
    ],
    ['{"cwd":"/home/alice"}', '{"cwd":"~"}'],
    ['in /home/alice.', 'in ~.'],
  ])('POSIX: %s', (input, output) => {
    expect(shortenPaths(input, posix)).toBe(output);
  });

  it.each(['/home/alicex/a', '/home/alice-2/a', '/home/alice.old/a', '/home/alice_b'])(
    'leaves a longer name that starts like a root: %s',
    (input) => {
      expect(shortenPaths(input, posix)).toBe(input);
    },
  );

  const windows = [
    { path: 'C:\\Users\\Alice', label: '~' },
    { path: 'C:\\Users\\Alice\\src\\my app', label: '<workspace>' },
    { path: '\\\\server\\share\\team', label: '<folder 2>' },
  ];

  it.each([
    ['cwd C:\\Users\\Alice\\x.txt', 'cwd ~\\x.txt'],
    ['cwd c:\\users\\alice\\x.txt', 'cwd ~\\x.txt'],
    ['cwd C:/Users/Alice/x.txt', 'cwd ~/x.txt'],
    ['{"path":"C:\\\\Users\\\\Alice\\\\src\\\\my app\\\\a.ts"}', '{"path":"<workspace>\\\\a.ts"}'],
    ['file:///c%3A/Users/Alice/src/my%20app/a.ts', 'file://<workspace>/a.ts'],
    ['uri /C:/Users/Alice/a', 'uri ~/a'],
    ['in C:\\Users\\Alice\\src\\my app\\b.ts', 'in <workspace>\\b.ts'],
    ['unc \\\\server\\share\\team\\doc.md', 'unc <folder 2>\\doc.md'],
    ['unc \\\\SERVER\\Share\\Team', 'unc <folder 2>'],
  ])('Windows: %s', (input, output) => {
    expect(shortenPaths(input, windows)).toBe(output);
  });

  it('skips roots that would hide too much: /, a drive, nothing', () => {
    const roots = [
      { path: '/', label: '~' },
      { path: 'C:\\', label: '~' },
      { path: '', label: '~' },
    ];
    expect(shortenPaths('/usr/bin C:\\Windows', roots)).toBe('/usr/bin C:\\Windows');
  });

  it('knows the spellings of a Windows path', () => {
    expect(spellings('C:\\Users\\A B')).toEqual([
      'C:\\Users\\A B',
      'C:/Users/A B',
      'C:\\\\Users\\\\A B',
      '/c:/Users/A B',
      '/C:/Users/A B',
      'C:/Users/A%20B',
      'C%3A/Users/A%20B',
      '/c:/Users/A%20B',
      '/c%3A/Users/A%20B',
      '/C:/Users/A%20B',
      '/C%3A/Users/A%20B',
    ]);
  });

  it('encodes a path as VS Code writes a URI: all but A-Z a-z 0-9 - . _ ~ / as UTF-8 %XX', () => {
    expect(uriEncoded('/home/jürgen/my proj (1)/a~b_c.d-e')).toBe(
      '/home/j%C3%BCrgen/my%20proj%20%281%29/a~b_c.d-e',
    );
    expect(uriEncoded('/c:/x')).toBe('/c%3A/x');
    expect(uriEncoded('/😀')).toBe('/%F0%9F%98%80');
  });

  it.each([
    ['file:///home/j%C3%BCrgen/x', 'file://~/x'],
    ['file:///home/j%c3%bcrgen/x', 'file://~/x'],
    ['/home/jürgen/x', '~/x'],
    ['file:///home/j%C3%BCrgen/my%20proj%20%281%29/a.ts', 'file://<workspace>/a.ts'],
    ['file:///home/j%C3%BCrgen/my%20proj%20(1)/a.ts', 'file://<workspace>/a.ts'],
    ['in /home/jürgen/my proj (1)/a.ts', 'in <workspace>/a.ts'],
    ['/home/j%C3%BCrgen%C3%BC/x', '/home/j%C3%BCrgen%C3%BC/x'],
    ['vscode-remote://ssh-remote%2Bmy-host/home/jürgen/x', 'vscode-remote://<remote>~/x'],
    [
      'vscode-remote://dev-container%2B7b22686f7374506174682233a7d/home/j%C3%BCrgen/x',
      'vscode-remote://<remote>~/x',
    ],
    ['authority ssh-remote+build.example.com ready', 'authority ssh-remote+<remote> ready'],
  ])('percent-encoded and remote: %s', (input, output) => {
    const roots = [
      { path: '/home/jürgen', label: '~' },
      { path: '/home/jürgen/my proj (1)', label: '<workspace>' },
    ];
    expect(shortenPaths(input, roots)).toBe(output);
  });

  it.each([
    ['/c%3A/Users/Max%20M%C3%BCller/x', '~/x'],
    ['file:///c%3a/users/max%20m%c3%bcller/x', 'file://~/x'],
    ['C:\\Users\\Max Müller\\x', '~\\x'],
    ['XC:\\Users\\Max Müller\\x', 'XC:\\Users\\Max Müller\\x'],
  ])('Windows, percent-encoded and after a letter: %s', (input, output) => {
    expect(shortenPaths(input, [{ path: 'C:\\Users\\Max Müller', label: '~' }])).toBe(output);
  });

  it('shortens 0, 1 and 1,000 occurrences, and a line of 100,000 characters, with one pattern', () => {
    const shorten = pathShortener(posix);
    expect(shorten('')).toBe('');
    expect(shorten('/home/alice')).toBe('~');
    expect(shorten('/home/alice/a '.repeat(1_000))).toBe('~/a '.repeat(1_000));
    const long = `${'y'.repeat(100_000)} /home/alice/z`;
    expect(shorten(long)).toBe(`${'y'.repeat(100_000)} ~/z`);
  });
});

describe('settings (NFR-REL-06)', () => {
  const schema = {
    'opencode.binaryPath': {},
    'opencode.reviewMode.default': { enum: ['perChange', 'perTask', 'none'] },
    'opencode.diff.maxTextSizeKB': {},
    'opencode.instructions.user.enabled': {},
    'opencode.instructions.user': {},
    'opencode.instructions.defaultOverride': {},
  };

  it.each([
    [true, undefined, 'true'],
    [512, undefined, '512'],
    ['perTask', { enum: ['perChange', 'perTask'] }, '"perTask"'],
    ['secret plan', { enum: ['perChange'] }, 'set, 11 characters'],
    ['x', undefined, 'set, 1 character'],
    ['', undefined, 'empty'],
    [['a'], undefined, 'set, 1 entry'],
    [['a', 'b'], undefined, 'set, 2 entries'],
    [{ apiKey: 'sk-1' }, undefined, 'set'],
    [null, undefined, 'null'],
    [Number.NaN, undefined, 'set'],
  ])('shows %j (schema %j) as %s', (value, each, shown) => {
    expect(describeValue(value, each)).toBe(shown);
  });

  it('lists nothing when every setting has its default', () => {
    expect(
      settingLines({
        schema,
        inspect: () => ({ defaultValue: 'x' }),
        binaryPathKey: 'opencode.binaryPath',
        binaryResolved: 'not checked yet',
      }),
    ).toEqual([]);
  });

  it('lists what differs, never free text: the instructions as their length, the binary path as set', () => {
    const values: Record<
      string,
      { defaultValue?: unknown; globalValue?: unknown; workspaceValue?: unknown }
    > = {
      'opencode.binaryPath': { defaultValue: '', globalValue: '/home/alice/bin/opencode' },
      'opencode.reviewMode.default': {
        defaultValue: 'perTask',
        workspaceValue: 'perChange',
        globalValue: 'none',
      },
      'opencode.diff.maxTextSizeKB': { defaultValue: 512, globalValue: 512 },
      'opencode.instructions.user.enabled': { defaultValue: true, globalValue: false },
      'opencode.instructions.user': {
        defaultValue: '',
        globalValue: 'Never touch the secret plan.',
      },
      'opencode.instructions.defaultOverride': {
        defaultValue: '',
        globalValue: 'y'.repeat(50_000),
      },
    };
    const lines = settingLines({
      schema,
      inspect: (key) => values[key],
      binaryPathKey: 'opencode.binaryPath',
      binaryResolved: 'yes',
    });
    expect(lines).toEqual([
      '`opencode.binaryPath`: set; resolved: yes (user)',
      '`opencode.instructions.defaultOverride`: set, 50000 characters (user)',
      '`opencode.instructions.user`: set, 28 characters (user)',
      '`opencode.instructions.user.enabled`: false (user)',
      '`opencode.reviewMode.default`: "perChange" (workspace)',
    ]);
    expect(lines.join('\n')).not.toMatch(/secret plan|alice|yyy/);
  });

  it(`lists at most ${String(MAX_SETTINGS)} settings, with the count of the rest`, () => {
    const many = Object.fromEntries(
      Array.from({ length: 1_000 }, (_, i) => [`opencode.s${String(i).padStart(4, '0')}`, {}]),
    );
    const lines = settingLines({
      schema: many,
      inspect: () => ({ defaultValue: false, globalValue: true }),
      binaryPathKey: 'opencode.binaryPath',
      binaryResolved: 'no',
    });
    expect(lines).toHaveLength(MAX_SETTINGS + 1);
    expect(lines.at(-1)).toBe('800 more settings left out');
  });

  it('reads only opencode.* settings', () => {
    expect(
      settingLines({
        schema: { 'editor.fontSize': {}, 'other.opencode.x': {} },
        inspect: () => ({ defaultValue: 1, globalValue: 2 }),
        binaryPathKey: 'opencode.binaryPath',
        binaryResolved: 'no',
      }),
    ).toEqual([]);
  });
});

describe('report facts (NFR-REL-06)', () => {
  it.each([
    [undefined, 'local'],
    ['', 'local'],
    ['dev-container', 'dev-container'],
    ['attached-container', 'dev-container'],
    ['ssh-remote', 'ssh-remote'],
    ['wsl', 'wsl'],
    ['codespaces', 'codespaces'],
    ['tunnel', 'other'],
    ['my-host.example', 'other'],
  ])('remote %s is %s', (name, kind) => {
    expect(remoteKind(name)).toBe(kind);
  });

  it('names the UI kind, the log level, and only versions X.Y.Z', () => {
    expect([uiKindName(1), uiKindName(2), uiKindName(undefined)]).toEqual([
      'desktop',
      'web',
      'unknown',
    ]);
    expect([0, 1, 2, 3, 4, 5, 9].map(logLevelName)).toEqual([
      'off',
      'trace',
      'debug',
      'info',
      'warning',
      'error',
      'unknown (9)',
    ]);
    expect(versionOnly('2.4.3')).toBe('2.4.3');
    expect(versionOnly('2.5.0-beta.1')).toBe('2.5.0-beta.1');
    expect(versionOnly('2.4.3 secret plan')).toBeUndefined();
    expect(versionOnly(undefined)).toBeUndefined();
    expect(productName('Visual Studio Code - Insiders')).toBe('Visual Studio Code - Insiders');
    expect(productName('a`b<script>')).toBe('a?b?script?');
    expect(productName('z'.repeat(1_000))).toHaveLength(60);
  });

  it('chooses a fence no line can end', () => {
    expect(fenceFor('plain')).toBe('```');
    expect(fenceFor('a ``` b')).toBe('````');
    expect(fenceFor('`'.repeat(10))).toBe('`'.repeat(11));
  });

  it('fits the newest lines of a tail into its budget', () => {
    expect(fitTail([], 0, 100)).toEqual({ kept: [], leftOut: 0 });
    expect(fitTail(['a', 'b', 'c'], 2, 4)).toEqual({ kept: ['b', 'c'], leftOut: 3 });
    expect(fitTail(['a'], 0, 0)).toEqual({ kept: [], leftOut: 1 });
  });
});

describe('buildReport (NFR-REL-06)', () => {
  it('starts with the review line and has the versions, environment, settings and state', () => {
    const { text } = buildReport(
      facts({
        extension: {
          version: '0.8.0',
          commit: 'c593eff0123456789abcdef0123456789abcdef0',
          dev: false,
        },
      }),
      options,
    );
    expect(text.split('\n')[0]).toBe(
      '> Review this before you share it. It has no prompts, answers or file contents.',
    );
    for (const line of [
      '- Extension: 0.8.0 (build c593eff01234)',
      '- OpenCode (`/api/info`): 2.4.3',
      '- OpenCode (`--version`): 2.4.3 (supported)',
      '- Tested OpenCode versions: >=2.4.1 <2.5.0',
      '- VS Code: 1.107.0 (Visual Studio Code)',
      '- Remote: local',
      '- UI: desktop',
      '- Extension host: linux 6.8.0 arm64',
      '- Workspace folders: 1',
      '- Workspace trusted: yes',
      '- Log level: info (OpenCode), info (OpenCode Server)',
      'All OpenCode settings have their defaults.',
      '- Instance: running',
      '- Last failure: none',
      '- Last exit: none',
      '- Connection: connected',
      '- Model providers: ok',
      '- Sessions: 2 main sessions, 1 subagent, 1 running, 0 waiting, 0 held changes',
      '## Log: OpenCode (0 lines)',
      '## Log: OpenCode Server (0 lines)',
      'No lines.',
    ]) {
      expect(text).toContain(line);
    }
  });

  it('a server never started, untrusted, and one that crashed', () => {
    const never = buildReport(
      facts({
        opencode: { info: undefined, binary: undefined, testedRange: '>=2.4.1 <2.5.0' },
        environment: {
          ...facts().environment,
          trusted: false,
          serverLogLevel: undefined,
          folders: 0,
        },
        state: {
          ...facts().state,
          instance: 'untrusted',
          connection: 'error',
          providers: 'unknown',
          sessions: { main: 0, subagents: 0, running: 0, waiting: 0, heldChanges: 0 },
        },
      }),
      options,
    ).text;
    expect(never).toContain('- OpenCode (`/api/info`): not running');
    expect(never).toContain('- OpenCode (`--version`): not checked yet');
    expect(never).toContain('- Workspace trusted: no');
    expect(never).toContain('- Instance: untrusted');
    expect(never).toContain('- Log level: info (OpenCode), no server log yet');
    expect(never).toContain(
      '- Sessions: 0 main sessions, 0 subagents, 0 running, 0 waiting, 0 held changes',
    );
    const crashed = buildReport(
      facts({
        opencode: {
          info: undefined,
          binary: { version: '2.4.3', verdict: 'supported' },
          testedRange: 'x',
        },
        state: {
          ...facts().state,
          instance: 'failed',
          failure: 'crashed (code 1, signal none)',
          lastExit: { code: 1, signal: null },
          sessions: { main: 1, subagents: 30, running: 0, waiting: 1, heldChanges: 1 },
        },
      }),
      options,
    ).text;
    expect(crashed).toContain('- OpenCode (`/api/info`): not running');
    expect(crashed).toContain('- Last failure: crashed (code 1, signal none)');
    expect(crashed).toContain('- Last exit: code 1, signal none');
    expect(crashed).toContain(
      '- Sessions: 1 main session, 30 subagents, 0 running, 1 waiting, 1 held change',
    );
  });

  it('log tails of 0, 1, 2,000 and 2,001 lines: "1 earlier line left out"', () => {
    const at = (n: number) => buildReport(facts({ logs: logsOf(ring(n), ring(0)) }), options).text;
    expect(at(0)).toContain('## Log: OpenCode (0 lines)\n\nNo lines.');
    expect(at(1)).toContain(
      '## Log: OpenCode (1 line)\n\n```text\n2026-12-16T10:00:00.000Z [info] line 1\n```',
    );
    const full = at(2_000);
    expect(full).toContain('## Log: OpenCode (2000 lines)');
    expect(full).not.toContain('earlier line');
    const over = at(2_001);
    expect(over).toContain('## Log: OpenCode (2000 lines)\n\n1 earlier line left out.');
    expect(over).not.toContain('[info] line 1\n');
    expect(over).toContain('[info] line 2001');
  });

  it('stays under 1 MB with both tails full of lines of 100,000 characters, the newest kept', () => {
    const long = (i: number) => `${String(i)} ${'é'.repeat(100_000)}`;
    const report = buildReport(
      facts({ logs: logsOf(ring(2_001, long), ring(2_001, long)) }),
      options,
    );
    expect(report.bytes).toBeLessThan(REPORT_MAX_BYTES);
    expect(report.bytes).toBe(bytes(report.text));
    expect(report.text).toMatch(
      /## Log: OpenCode \((\d+) lines\)\n\n(\d+) earlier lines left out\./,
    );
    expect(report.text).toContain('[info] 2001 ');
    expect(report.text).toContain('more characters]');
    // Both tails got their share.
    expect(report.text.match(/\[info\] 2001 /g)).toHaveLength(2);
  });

  it('a server tail that needs little leaves the rest to the other', () => {
    const big = (i: number) => `${String(i)} ${'z'.repeat(1_990)}`;
    const report = buildReport(facts({ logs: logsOf(ring(2_000, big), ring(1)) }), options);
    expect(report.text).toContain('## Log: OpenCode Server (1 line)');
    const kept = /## Log: OpenCode \((\d+) lines\)/.exec(report.text)?.[1];
    expect(Number(kept)).toBeGreaterThan(400);
  });

  it('cuts the whole text at the limit as a last resort, with a note', () => {
    const report = buildReport(facts({ logs: logsOf(ring(50), ring(50)) }), {
      ...options,
      redact: (text) => text.replace(/line/g, 'x'.repeat(2_000)),
      maxBytes: 20_000,
    });
    expect(report.bytes).toBeLessThanOrEqual(20_000);
    expect(report.text.endsWith('[The report was cut here: it reached its size limit.]\n')).toBe(
      true,
    );
  });

  it('a section of 0, 1 and 500 lines (the MCP servers of #428); 5,000 are cut', () => {
    const section = (count: number): ReportSection => ({
      title: 'MCP servers',
      empty: 'No MCP servers are configured.',
      lines: Array.from({ length: count }, (_, i) => `server-${String(i + 1)}: connected`),
    });
    const text = (count: number) =>
      buildReport(facts({ sections: [section(count)] }), options).text;
    expect(text(0)).toContain('## MCP servers\n\nNo MCP servers are configured.\n');
    expect(text(1)).toContain('## MCP servers\n\n- server-1: connected\n');
    expect(text(500)).toContain('- server-500: connected\n');
    expect(text(500)).not.toContain('left out');
    const cut = text(5_000);
    expect(cut).toContain('- server-1000: connected\n');
    expect(cut).not.toContain('server-1001');
    expect(cut).toContain('4000 more lines left out');
    const wide = buildReport(
      facts({
        sections: [
          {
            title: 'MCP servers',
            empty: '',
            lines: Array.from({ length: 1_000 }, () => 'w'.repeat(1_000)),
          },
        ],
      }),
      options,
    );
    expect(wide.bytes).toBeLessThan(REPORT_MAX_BYTES);
    expect(wide.text).toMatch(/\d+ more lines left out/);
  });

  it('a log line with ``` cannot end its block', () => {
    const tail = new LogRing({ now: () => AT });
    tail.push('info', 'say ```end``` ````');
    const { text } = buildReport(facts({ logs: logsOf(tail, ring(0)) }), options);
    expect(text).toContain('`````text\n');
  });

  it('SPEC-PLAT-04: no password, provider key, bearer token, token in a URL or JSON apiKey; paths shortened', () => {
    const extension = new LogRing({ now: () => AT });
    const server = new LogRing({ now: () => AT });
    const logger = new Logger(teeSink(nullSink(), extension, () => 1));
    logger.addSecret(PASSWORD);
    const serverLine = (line: string) => server.push('info', logger.redact(line));
    logger.info(
      `Starting OpenCode in /home/alice/work/my project, database /home/alice/.cfg/s1/opencode/opencode.db`,
    );
    logger.debug(`password ${PASSWORD}`);
    logger.error(
      'request failed',
      new Error(`Authorization: Bearer abcdefghijklmnop1234 at C:\\Users\\Alice\\x`),
    );
    serverLine('level=INFO msg="provider" key=sk-ant-api03-abcdefghijklmnopqrstuvwx');
    serverLine(
      'level=DEBUG url=https://api.example.com/v1?token=tok_1234567890abcdef path=/home/alice/a',
    );
    serverLine('level=DEBUG body={"apiKey":"AIzaSyA-abcdefghijklmnopqrstuvwxyz12345","model":"m"}');
    serverLine(`level=ERROR ${basicAuthorization(PASSWORD)}`);
    const report = buildReport(
      facts({
        logs: logsOf(extension, server),
        settings: ['`opencode.binaryPath`: set; resolved: yes (user)'],
      }),
      {
        reviewLine: options.reviewLine,
        shorten: pathShortener([
          { path: '/home/alice', label: '~' },
          { path: '/home/alice/work/my project', label: '<workspace>' },
          { path: '/home/alice/.cfg/s1', label: '<storage>' },
          { path: 'C:\\Users\\Alice', label: '~' },
        ]),
        redact: (text) => logger.redact(text),
      },
    ).text;
    for (const secret of [
      PASSWORD,
      'abcdefghijklmnop1234',
      'sk-ant-api03',
      'tok_1234567890abcdef',
      'AIzaSyA',
      basicAuthorization(PASSWORD).slice(6),
      'alice',
      'Alice',
    ]) {
      expect(report).not.toContain(secret);
    }
    expect(report).toContain(
      'Starting OpenCode in <workspace>, database <storage>/opencode/opencode.db',
    );
    expect(report).toContain('path=~/a');
    expect(report).toContain('~\\x');
  });
});

describe('buildReport: redaction before the cut (review of #442)', () => {
  it('a prefixed token (sk-, ghp_) across the 500-character cut of a fact or a section line is still redacted', () => {
    // Cut first, 7 characters of the key and 13 of the token would be left after their prefixes: too short to be found.
    // Redacted first, both lines fit in 500 characters with the whole marker.
    const pad = (n: number) => 'p'.repeat(n);
    const report = buildReport(
      facts({
        settings: [`${pad(489)} sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123`],
        sections: [
          {
            title: 'MCP servers',
            empty: '',
            lines: [`${pad(477)} sent ghp_abcdefghijklmnopqrstuvwxyz0123`],
          },
        ],
      }),
      { ...options, redact: (text) => redact(text) },
    ).text;
    for (const fragment of ['sk-ant', 'ghp_', 'abcdef']) {
      expect(report).not.toContain(fragment);
    }
    expect(report.match(/\[REDACTED\]/g)?.length).toBe(2);
  });
});
