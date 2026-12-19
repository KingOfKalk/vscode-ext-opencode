// SPEC-PLAT-04 and SPEC-INST-13: redaction and what the extension log accepts.
import { describe, expect, it } from 'vitest';
import { ApiClient } from '../../src/api/client';
import { ChatActionRunner } from '../../src/chat/actions';
import { Logger, type LogSink, serverLineLevel } from '../../src/log/logger';
import { REDACTED, redact } from '../../src/log/redact';
import { basicAuthorization } from '../../src/instance/process';
import { SessionStore } from '../../src/store/store';

const PASSWORD = 'k3Y-7vQ_xZ9pLm2nB4cD6eF8gH0jK1lM3oP5qR7sT9u';

function channel(): LogSink & { lines: string[] } {
  const lines: string[] = [];
  const write = (level: string) => (message: string) => lines.push(`[${level}] ${message}`);
  return {
    lines,
    trace: write('trace'),
    debug: write('debug'),
    info: write('info'),
    warn: write('warning'),
    error: write('error'),
  };
}

describe('redact', () => {
  it('removes a known secret wherever it appears', () => {
    expect(redact(`env OPENCODE=${PASSWORD} and again ${PASSWORD}.`, [PASSWORD])).toBe(
      `env OPENCODE=${REDACTED} and again ${REDACTED}.`,
    );
  });

  it('does not treat short values as secrets', () => {
    expect(redact('a b c', ['a'])).toBe('a b c');
  });

  it.each([
    ['{"apiKey":"sk-123","name":"x"}', `{"apiKey":"${REDACTED}","name":"x"}`],
    ['{"access_token": "abc\\"def"}', `{"access_token": "${REDACTED}"}`],
    ['{\'client_secret\': "s3cr3t"}', `{'client_secret': "${REDACTED}"}`],
    ['level=INFO token=abc123 tokens=42', `level=INFO token=${REDACTED} tokens=42`],
    ['OPENCODE_PASSWORD="two words" next=1', `OPENCODE_PASSWORD=${REDACTED} next=1`],
    ['GET /x?api_key=abc&b=2', `GET /x?api_key=${REDACTED}&b=2`],
    ['Authorization: Basic b3BlbmNvZGU6eHl6', `Authorization: ${REDACTED}`],
    ['authorization: Bearer abc.def.ghi', `authorization: ${REDACTED}`],
    ['x-api-key: abcdef', `x-api-key: ${REDACTED}`],
    ['password: hunter22', `password: ${REDACTED}`],
    ['sent Bearer abcdefghij1234 upstream', `sent Bearer ${REDACTED} upstream`],
    // OAuth records and the usual key names.
    [
      '{"type":"oauth","access":"at-1","refresh":"rt-2","expires":1}',
      `{"type":"oauth","access":"${REDACTED}","refresh":"${REDACTED}","expires":1}`,
    ],
    ['access=at-1 refresh=rt-2', `access=${REDACTED} refresh=${REDACTED}`],
    [
      '{"api_key":"k","accessToken":"a","refreshToken":"r"}',
      `{"api_key":"${REDACTED}","accessToken":"${REDACTED}","refreshToken":"${REDACTED}"}`,
    ],
    // Values that are no strings.
    [
      '{"token": 123456, "secret": true, "apiKey": null}',
      `{"token": "${REDACTED}", "secret": "${REDACTED}", "apiKey": "${REDACTED}"}`,
    ],
    // Provider keys by prefix, anywhere.
    ['key sk-proj-abcdefghijklmnop1234 used', `key ${REDACTED} used`],
    ['sk-ant-api03-abcdefghijklmnopqrst', REDACTED],
    ['xai-abcdefghijklmnopqrstuv', REDACTED],
    ['ghp_abcdefghijklmnopqrstuvwxyz0123456789', REDACTED],
    ['gho_abcdefghijklmnopqrstuvwxyz0123456789', REDACTED],
    ['github_pat_11ABCDEFG0123456789_abcdefghij', REDACTED],
    ['AIzaSyA-abcdefghijklmnopqrstuvwxyz12345', REDACTED],
  ])('redacts %s', (input, output) => {
    expect(redact(input)).toBe(output);
  });

  it('keeps lines without secrets as they are', () => {
    const line =
      'timestamp=2026-12-01T10:00:00Z level=INFO message="session created" sessionID=ses_1';
    expect(redact(line)).toBe(line);
  });

  it.each([
    'task-abcdefghijklmnopqrstuvwxyz',
    'risk-assessment-for-the-whole-project',
    'sk-short',
    '{"tokens": 120, "maxTokens": 4096, "accessible": true}',
    'access denied for no_access=1',
    'AIza',
  ])('keeps %s', (line) => {
    expect(redact(line)).toBe(line);
  });

  it('removes the Basic auth header of the password', () => {
    const header = basicAuthorization(PASSWORD);
    expect(redact(`header ${header}`, [PASSWORD])).toBe(`header Basic ${REDACTED}`);
  });
});

describe('Logger', () => {
  it('SPEC-PLAT-04 AC-1: at trace, a prompt "secret plan" never reaches the channel', () => {
    const sink = channel();
    const logger = new Logger(sink);
    logger.apiCall('POST', '/api/session/ses_1/prompt?text=secret%20plan', 200, 12.4);
    logger.apiCall('GET', '/api/fs/find?query=secret+plan#secret plan', 200, 3);
    logger.event('session.next.text.delta');
    logger.trace('event session.created');
    expect(sink.lines).toEqual([
      '[debug] POST /api/session/ses_1/prompt 200 12 ms',
      '[debug] GET /api/fs/find 200 3 ms',
      '[trace] event session.next.text.delta',
      '[trace] event session.created',
    ]);
    expect(sink.lines.join('\n')).not.toMatch(/secret.plan/);
  });

  it('SPEC-PLAT-04 AC-1: a prompt sent from a chat editor never reaches the channel, sent or failed', async () => {
    const sink = channel();
    const logger = new Logger(sink);
    let fail = false;
    const client = new ApiClient({
      origin: 'http://127.0.0.1:4096',
      authorization: basicAuthorization(PASSWORD),
      log: logger,
      fetch: () =>
        Promise.resolve(
          fail
            ? new Response(
                JSON.stringify({ type: 'provider.auth', message: 'Rejected: secret plan' }),
                { status: 400 },
              )
            : new Response(JSON.stringify({ data: { id: 'inb_1' } }), { status: 200 }),
        ),
    });
    const store = new SessionStore(logger);
    store.applySnapshot({
      sessions: [{ id: 'ses_1', time: { created: 1, updated: 1 } }],
      active: {},
      permissions: [],
      forms: [],
      messages: new Map(),
      inbox: new Map(),
    });
    const actions = new ChatActionRunner({
      store,
      client: () => client,
      log: logger,
      t: (text) => text,
    });
    expect(await actions.send('ses_1', 'secret plan')).toEqual({ ok: true });
    fail = true;
    expect((await actions.send('ses_1', 'secret plan')).ok).toBe(false);
    expect(
      sink.lines.filter((line) =>
        /^\[debug\] POST \/api\/session\/ses_1\/prompt \d+ \d+ ms$/.test(line),
      ),
    ).toHaveLength(2);
    expect(sink.lines).toContain('[warning] Sending a message failed: provider.auth');
    expect(sink.lines.join('\n')).not.toMatch(/secret.plan/);
  });

  it('redacts the instance password from every line until it is forgotten', () => {
    const sink = channel();
    const logger = new Logger(sink);
    const forget = logger.addSecret(PASSWORD);
    logger.info(`started with ${PASSWORD}`);
    logger.error(`failed: ${PASSWORD}`, new Error(`inner ${PASSWORD}`));
    forget();
    logger.warn(`after ${PASSWORD}`);
    expect(sink.lines[0]).toBe(`[info] started with ${REDACTED}`);
    expect(sink.lines[1]).toMatch(
      /^\[error\] failed: \[REDACTED\]\nError: inner \[REDACTED\]\n\s+at /,
    );
    expect(sink.lines[2]).toBe(`[warning] after ${PASSWORD}`);
  });

  it('redacts key values in messages', () => {
    const sink = channel();
    new Logger(sink).debug('credential {"key":"sk-live-1"}');
    expect(sink.lines).toEqual([`[debug] credential {"key":"${REDACTED}"}`]);
  });
});

describe('serverLineLevel (SPEC-INST-13)', () => {
  it('maps the logfmt level of an OpenCode line to the channel method', () => {
    expect(serverLineLevel('timestamp=1 level=DEBUG message=x')).toBe('debug');
    expect(serverLineLevel('timestamp=1 level=INFO message=x')).toBe('info');
    expect(serverLineLevel('timestamp=1 level=WARN message=x')).toBe('warn');
    expect(serverLineLevel('timestamp=1 level=ERROR message=x')).toBe('error');
    expect(serverLineLevel('panic: something')).toBe('info');
  });
});

describe('redact: more shapes (#447)', () => {
  it.each([
    // Spaces round `=` and `:`.
    ['password = hunter22 next', `password = ${REDACTED} next`],
    ['password : hunter22', `password : ${REDACTED}`],
    ['aws_secret_access_key = wJalrXUtnFEMIK7MDENGbPxRfiCY', `aws_secret_access_key = ${REDACTED}`],
    ['aws_secret_access_key=wJalrXUtnFEMIK7MDENGbPxRfiCY', `aws_secret_access_key=${REDACTED}`],
    // YAML and JS with quoted values.
    ['apiKey: "abc def"', `apiKey: ${REDACTED}`],
    ["{ password: 'hunter 22' }", `{ password: ${REDACTED} }`],
    ["{ 'apiKey': 'abc' }", `{ 'apiKey': "${REDACTED}" }`],
    // A whole quoted value with spaces.
    ["token='abc def ghi' next=1", `token=${REDACTED} next=1`],
    ['token = "abc def ghi"', `token = ${REDACTED}`],
    // The user info of a URL.
    [
      'clone https://user:pw123@example.com/repo.git',
      `clone https://${REDACTED}@example.com/repo.git`,
    ],
    ['ssh://git@example.com/x', `ssh://${REDACTED}@example.com/x`],
    // Forge and cloud tokens by prefix.
    ['ghu_abcdefghijklmnopqrstuvwxyz0123456789', REDACTED],
    ['ghs_abcdefghijklmnopqrstuvwxyz0123456789', REDACTED],
    ['ghr_abcdefghijklmnopqrstuvwxyz0123456789', REDACTED],
    ['ghp_abcdefghijklmnopqrstuvwxyz0123456789', REDACTED],
    ['gho_abcdefghijklmnopqrstuvwxyz0123456789', REDACTED],
    ['github_pat_11ABCDEFG0123456789_abcdefghij', REDACTED],
    ['used glpat-abcdefghijklmnopqrst here', `used ${REDACTED} here`],
    ['id AKIAIOSFODNN7EXAMPLE end', `id ${REDACTED} end`],
    // Cookie headers, the whole value.
    ['Cookie: session=abc; theme=dark', `Cookie: ${REDACTED}`],
    ['set-cookie: sid=xyz; Path=/; HttpOnly\nnext line', `set-cookie: ${REDACTED}\nnext line`],
    ['{"cookie":"sid=1"}', `{"cookie":"${REDACTED}"}`],
    // OAuth query parameters.
    [
      'GET /cb?code=4/0AX4XfWh&state=s1&access_token=at1&refresh_token=rt1&client_secret=cs1',
      `GET /cb?code=${REDACTED}&state=s1&access_token=${REDACTED}&refresh_token=${REDACTED}&client_secret=${REDACTED}`,
    ],
  ])('redacts %s', (input, output) => {
    expect(redact(input)).toBe(output);
  });

  it.each([
    'process exited with code=1 signal=null',
    'https://example.com/a@b',
    'user@example.com wrote',
    'cookies: 3',
    'the tokens = 120 used',
    'keyboard: us',
    'AKIA',
    'ghp_short',
    '{"maxTokens": 4096}',
  ])('keeps %s', (line) => {
    expect(redact(line)).toBe(line);
  });

  it('is idempotent: a redacted line stays as it is', () => {
    const line =
      'password = "a b" Cookie: x=1\ntoken=abc https://u:p@h/ ghp_abcdefghijklmnopqrstuvwxyz01';
    expect(redact(redact(line))).toBe(redact(line));
  });

  it.each([
    ['dotted', 'a.'.repeat(100_000)],
    ['a key name', `${'k'.repeat(200_000)}=x`],
    ['spaces after a key', `token${' '.repeat(200_000)}x`],
    ['an open quote', `token="${'a'.repeat(200_000)}`],
    ['schemes', 'a://'.repeat(50_000)],
    ['a long word', 'x'.repeat(200_000)],
  ])('runs in linear time on a line of 200,000 characters: %s', (_name, line) => {
    const start = performance.now();
    redact(line);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

describe('redact: a flag whose value is the next word (#428, SPEC-CFG-08)', () => {
  const secret = '9f8e7d6c5b4a39281706f5e4d3c2b1a0';

  it('--token, --api-key, --password, --secret and a short -key, in a command line', () => {
    for (const flag of [
      '--token',
      '--api-key',
      '--password',
      '--secret',
      '--access-token',
      '-key',
    ]) {
      expect(redact(`uvx server ${flag} ${secret} --verbose`), flag).toBe(
        `uvx server ${flag} [REDACTED] --verbose`,
      );
      expect(redact(`${flag}\t${secret}`), flag).toBe(`${flag}\t[REDACTED]`);
      expect(redact(`${flag}   ${secret}`), flag).toBe(`${flag}   [REDACTED]`);
    }
    expect(redact('--API-KEY abc')).toBe('--API-KEY [REDACTED]');
  });

  it('several flags in one line, and doing it twice changes nothing', () => {
    const once = redact(`srv --token ${secret} --password hunter2 --name x`);
    expect(once).toBe('srv --token [REDACTED] --password [REDACTED] --name x');
    expect(redact(once)).toBe(once);
  });

  it('does not touch a flag that only starts like one, or words that are no flag', () => {
    for (const line of [
      '--token-file path/to/file',
      '--keyword value',
      '--key-size 4096',
      '--secretary x',
      'token count 5',
      'the token is valid',
      'key press 5',
      'password required',
      '--verbose --debug',
      'a-token x',
      '--token',
      '--token ',
    ]) {
      expect(redact(line), line).toBe(line);
    }
  });

  it('is fast on a long line of dashes, spaces and flags', () => {
    const lines = [
      '-'.repeat(200_000),
      `${'--token '.repeat(30_000)}x`,
      `--${'a'.repeat(200_000)}`,
    ];
    const begin = Date.now();
    for (const line of lines) redact(line);
    expect(Date.now() - begin).toBeLessThan(2000);
  });
});
