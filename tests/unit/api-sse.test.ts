// SPEC-API-02: the SSE line parser.
import { describe, expect, it } from 'vitest';
import { SseParser } from '../../src/api/sse';

describe('SseParser', () => {
  it('reads the data of a message and ignores heartbeat comments', () => {
    const parser = new SseParser();
    expect(parser.push(': heartbeat\n\n')).toEqual([]);
    expect(parser.push('data: {"type":"server.connected"}\n\n')).toEqual([
      { data: '{"type":"server.connected"}' },
    ]);
  });

  it('joins several data lines with a line feed and reads event and id', () => {
    const parser = new SseParser();
    expect(parser.push('event: tick\nid: 7\ndata: a\ndata: b\n\n')).toEqual([
      { data: 'a\nb', event: 'tick', id: '7' },
    ]);
    // The last event ID stays for the next message.
    expect(parser.push('data: c\n\n')).toEqual([{ data: 'c', id: '7' }]);
  });

  it('puts messages together from chunks that end anywhere', () => {
    const parser = new SseParser();
    const text = 'data: {"a":1}\n\ndata: {"b":2}\n\n';
    const messages = [...text].flatMap((char) => parser.push(char));
    expect(messages.map((message) => message.data)).toEqual(['{"a":1}', '{"b":2}']);
  });

  it('accepts \\r\\n and \\r as line ends, also when \\r and \\n arrive in two chunks', () => {
    const parser = new SseParser();
    expect(parser.push('data: x\r\n\r\n')).toEqual([{ data: 'x' }]);
    // A \r at the end of a chunk waits: it may be the first half of a \r\n.
    expect(parser.push('data: y\r\r')).toEqual([]);
    expect(parser.push('data: z\r')).toEqual([{ data: 'y' }]);
    expect(parser.push('\n\r')).toEqual([]);
    expect(parser.push('\n')).toEqual([{ data: 'z' }]);
  });

  it('drops a message without data and keeps a value without the space after the colon', () => {
    const parser = new SseParser();
    expect(parser.push('event: x\n\n')).toEqual([]);
    expect(parser.push('data:no-space\n\n')).toEqual([{ data: 'no-space' }]);
  });
});
