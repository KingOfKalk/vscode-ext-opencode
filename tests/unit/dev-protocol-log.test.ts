// SPEC-DIST-06, SPEC-PLAT-04: the dev command "Log Protocol Messages" writes the type, the IDs and
// the size of every message between the host and the chat editors, never text or payload content,
// and never more than a bounded number of lines.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  describe as describeMessage,
  MAX_LINES,
  ProtocolLog,
  sizeOf,
  WINDOW_MS,
} from '../../src/dev/protocolLog';
import { createProtocolLog, registerDevCommands } from '../../src/dev/commands';
import manifest from '../../src/dev/manifest.json';
import { Logger } from '../../src/log/logger';
import { SessionStore } from '../../src/store/store';
import { mock } from './vscode-mock';

const SECRET = 'secret plan /canary';

describe('describe (one line per message)', () => {
  it('names the direction, type, chat, IDs and size of a prompt, never its text', () => {
    const message = { type: 'send', sessionID: 'ses_1', text: SECRET };
    const line = describeMessage('from-webview', message, 'ses_1');
    expect(line).toBe(
      `[oc-dev-protocol-log] from-webview send chat=ses_1 session=ses_1 bytes=${String(JSON.stringify(message).length)}`,
    );
    expect(line).not.toContain('canary');
  });

  it('names the IDs of a command and the number of requests, not feedback', () => {
    const line = describeMessage(
      'from-webview',
      {
        type: 'command',
        command: 'opencode.pending.deny',
        sessionID: 'ses_1',
        request: 'per_1',
        requests: ['a', 'b', 'c'],
        step: ['a'],
        feedback: SECRET,
        text: SECRET,
      },
      'ses_1',
    );
    expect(line).toContain('command=opencode.pending.deny');
    expect(line).toContain('request=per_1');
    expect(line).toContain('requests=3');
    expect(line).toContain('step=1');
    expect(line).not.toContain('canary');
  });

  it('names the message IDs of a patch, the first five, and the counts, never the content', () => {
    const messages = Array.from({ length: 8 }, (_, index) => ({
      id: `msg_${String(index)}`,
      role: 'user',
      text: SECRET,
    }));
    const line = describeMessage(
      'to-webview',
      {
        type: 'patch',
        protocol: 3,
        messages,
        order: messages.map((m) => m.id),
        session: { title: SECRET },
      },
      'ses_1',
    );
    expect(line).toContain('messages=8');
    expect(line).toContain('ids=msg_0,msg_1,msg_2,msg_3,msg_4,...');
    expect(line).toContain('order=8');
    expect(line).not.toContain('msg_5');
    expect(line).not.toContain('canary');
  });

  it('names an init by its session and message IDs, a result by its action and outcome only', () => {
    expect(
      describeMessage(
        'to-webview',
        {
          type: 'init',
          sessionID: 'ses_1',
          strings: { a: SECRET },
          messages: [{ id: 'msg_1', text: SECRET }],
        },
        'ses_1',
      ),
    ).toMatch(
      /^\[oc-dev-protocol-log\] to-webview init chat=ses_1 session=ses_1 messages=1 ids=msg_1 bytes=\d+$/,
    );
    const result = describeMessage(
      'to-webview',
      { type: 'result', action: 'send', ok: false, error: SECRET, text: SECRET },
      'ses_1',
    );
    expect(result).toContain('action=send ok=false');
    expect(result).not.toContain('canary');
  });

  it.each([
    ['a type that is no type of the protocol', { type: SECRET, text: SECRET }],
    ['a type of the other direction', { type: 'init', sessionID: SECRET }],
    ['no object', SECRET],
    ['null', null],
    ['an array', [SECRET]],
  ])('writes %s as unknown, with its size', (_name, message) => {
    const line = describeMessage('from-webview', message, 'ses_1');
    expect(line).toMatch(/^\[oc-dev-protocol-log\] from-webview unknown chat=ses_1 bytes=\S+$/);
    expect(line).not.toContain('canary');
  });

  it('writes an ID that is no ID (text, a path) as ?', () => {
    const line = describeMessage(
      'from-webview',
      { type: 'send', sessionID: SECRET },
      '/home/me/secret plan',
    );
    expect(line).toContain('chat=?');
    expect(line).toContain('session=?');
    expect(line).not.toContain('secret');
  });

  it('cuts a very long ID', () => {
    const line = describeMessage(
      'from-webview',
      { type: 'cancel', sessionID: 'a'.repeat(10_000) },
      's',
    );
    expect(line.length).toBeLessThan(300);
    expect(line).toContain('(10000 characters)');
  });

  it('counts bytes as UTF-8, a very large payload by its size only', () => {
    expect(sizeOf({ text: 'ä' })).toBe(String(JSON.stringify({ text: 'ä' }).length + 1));
    const big = { type: 'send', sessionID: 'ses_1', text: 'x'.repeat(5_000_000) };
    const line = describeMessage('from-webview', big, 'ses_1');
    expect(line.length).toBeLessThan(200);
    expect(line).toMatch(/bytes=50000\d\d$/);
  });

  it('writes ? for a size it cannot tell (a circular message)', () => {
    const circular: Record<string, unknown> = { type: 'ready' };
    circular.self = circular;
    expect(describeMessage('from-webview', circular, 'ses_1')).toMatch(/bytes=\?$/);
    expect(sizeOf(undefined)).toBe('?');
  });
});

describe('ProtocolLog', () => {
  let lines: string[];
  let log: ProtocolLog;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    lines = [];
    log = new ProtocolLog((line) => lines.push(line));
  });

  afterEach(() => {
    log.dispose();
    vi.useRealTimers();
  });

  it('is off until it is toggled: nothing is written, no size is computed', () => {
    const message = { toJSON: vi.fn(() => ({})) };
    log.toWebview('ses_1', message);
    log.fromWebview('ses_1', message);
    expect(lines).toEqual([]);
    expect(message.toJSON).not.toHaveBeenCalled();
    expect(log.enabled).toBe(false);
  });

  it('0, 1: one message, one line, in both directions; off again, nothing more', () => {
    expect(log.toggle()).toBe(true);
    log.toWebview('ses_1', { type: 'theme', theme: 'dark' });
    log.fromWebview('ses_1', { type: 'ready' });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('to-webview theme chat=ses_1 theme=dark');
    expect(lines[1]).toContain('from-webview ready chat=ses_1');
    expect(log.toggle()).toBe(false);
    log.fromWebview('ses_1', { type: 'ready' });
    expect(lines).toHaveLength(2);
  });

  it('n: stays below the limit, every message is a line', () => {
    log.toggle();
    for (let index = 0; index < MAX_LINES; index++) log.fromWebview('ses_1', { type: 'ready' });
    expect(lines).toHaveLength(MAX_LINES);
  });

  it('very large: a burst of 1000 messages writes the limit, then says how many it left out', () => {
    log.toggle();
    for (let index = 0; index < 1000; index++) {
      log.toWebview('ses_1', {
        type: 'patch',
        protocol: 3,
        messages: [{ id: `msg_${String(index)}` }],
      });
    }
    expect(lines).toHaveLength(MAX_LINES);
    vi.advanceTimersByTime(WINDOW_MS);
    expect(lines).toHaveLength(MAX_LINES + 1);
    expect(lines.at(-1)).toBe(
      `[oc-dev-protocol-log] ${String(1000 - MAX_LINES)} more messages not written (limit: ${String(MAX_LINES)} lines per second)`,
    );
    // The next window writes again.
    log.fromWebview('ses_1', { type: 'ready' });
    expect(lines).toHaveLength(MAX_LINES + 2);
  });

  it('computes no size for a message the limit leaves out (a huge one costs nothing then)', () => {
    log.toggle();
    for (let index = 0; index < MAX_LINES; index++) log.fromWebview('ses_1', { type: 'ready' });
    const huge = { toJSON: vi.fn(() => ({})) };
    log.fromWebview('ses_1', huge);
    expect(huge.toJSON).not.toHaveBeenCalled();
  });

  it('says what it left out when it is switched off', () => {
    log.toggle();
    for (let index = 0; index < MAX_LINES + 3; index++) log.fromWebview('ses_1', { type: 'ready' });
    log.toggle();
    expect(lines.at(-1)).toContain('3 more messages not written');
  });
});

describe('the commands', () => {
  beforeEach(() => {
    mock.reset();
  });

  it('are exactly those of src/dev/manifest.json', () => {
    const log = new ProtocolLog(() => undefined);
    registerDevCommands({
      store: new SessionStore({ debug: () => undefined, warn: () => undefined }),
      chats: { postToActive: () => true },
      protocolLog: log,
    });
    expect([...mock.commands.keys()].sort()).toEqual(
      manifest.commands.map((item) => item.command).sort(),
    );
    expect(manifest.commands.every((item) => item.command.startsWith(manifest.commandPrefix))).toBe(
      true,
    );
  });

  it('send the dev message to the active chat editor, or say there is none', async () => {
    const posted: object[] = [];
    let active = true;
    registerDevCommands({
      store: new SessionStore({ debug: () => undefined, warn: () => undefined }),
      chats: {
        postToActive: (message) => {
          if (active) posted.push(message);
          return active;
        },
      },
      protocolLog: new ProtocolLog(() => undefined),
    });
    await mock.commands.get('opencode.dev.showElementIds')?.();
    await mock.commands.get('opencode.dev.toggleLoudPalette')?.();
    expect(posted).toEqual([
      { type: 'dev', action: 'showElementIds' },
      { type: 'dev', action: 'toggleLoudPalette' },
    ]);
    active = false;
    await mock.commands.get('opencode.dev.showElementIds')?.();
    expect(mock.notifications.at(-1)?.message).toContain('open a chat editor');
  });

  it('toggle the protocol log and say so', async () => {
    const log = new ProtocolLog(() => undefined);
    registerDevCommands({
      store: new SessionStore({ debug: () => undefined, warn: () => undefined }),
      chats: { postToActive: () => true },
      protocolLog: log,
    });
    await mock.commands.get('opencode.dev.logProtocol')?.();
    expect(log.enabled).toBe(true);
    expect(mock.notifications.at(-1)?.message).toContain('is on');
    await mock.commands.get('opencode.dev.logProtocol')?.();
    expect(log.enabled).toBe(false);
    expect(mock.notifications.at(-1)?.message).toContain('is off');
  });

  it('open the store dump as an untitled JSON editor', async () => {
    const store = new SessionStore({ debug: () => undefined, warn: () => undefined });
    registerDevCommands({
      store,
      chats: { postToActive: () => true },
      protocolLog: new ProtocolLog(() => undefined),
    });
    await mock.commands.get('opencode.dev.dumpStore')?.();
    expect(mock.documents).toHaveLength(1);
    expect(mock.documents[0]?.language).toBe('json');
    expect(JSON.parse(mock.documents[0]?.content ?? '') as unknown).toMatchObject({
      source: 'oc-dev-store-dump',
      counts: { sessions: 0 },
    });
    expect(mock.shownDocuments).toHaveLength(1);
  });

  it('write the protocol log into the OpenCode log, through the redaction', () => {
    const written: string[] = [];
    const logger = new Logger({
      trace: () => undefined,
      debug: () => undefined,
      info: (line) => written.push(line),
      warn: () => undefined,
      error: () => undefined,
    });
    const log = createProtocolLog(logger);
    log.toggle();
    log.fromWebview('ses_1', { type: 'ready' });
    expect(written).toHaveLength(1);
    expect(written[0]).toContain('from-webview ready');
  });
});
