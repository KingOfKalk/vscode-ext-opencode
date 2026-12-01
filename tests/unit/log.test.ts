// SPEC-PLAT-04 and SPEC-INST-13: redaction and what the extension log accepts.
import { describe, expect, it } from 'vitest';
import { Logger, type LogSink, serverLineLevel } from '../../src/log/logger';
import { REDACTED, redact } from '../../src/log/redact';
import { basicAuthorization } from '../../src/instance/process';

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
  ])('redacts %s', (input, output) => {
    expect(redact(input)).toBe(output);
  });

  it('keeps lines without secrets as they are', () => {
    const line =
      'timestamp=2026-12-01T10:00:00Z level=INFO message="session created" sessionID=ses_1';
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
