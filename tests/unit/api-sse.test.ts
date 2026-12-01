// SPEC-API-02: the SSE line parser.
import { describe, expect, it } from 'vitest';
import { SseLimitError, SseParser } from '../../src/api/sse';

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
    // A \n at the start of the next chunk belongs to the \r that ended the last one.
    expect(parser.push('data: y\r\r')).toEqual([{ data: 'y' }]);
    expect(parser.push('data: z\r')).toEqual([]);
    expect(parser.push('\n\r')).toEqual([{ data: 'z' }]);
    expect(parser.push('\ndata: w\n\n')).toEqual([{ data: 'w' }]);
  });

  it('drops a message without data and keeps a value without the space after the colon', () => {
    const parser = new SseParser();
    expect(parser.push('event: x\n\n')).toEqual([]);
    expect(parser.push('data:no-space\n\n')).toEqual([{ data: 'no-space' }]);
  });

  it('reads a multi-megabyte event that arrives in small chunks in linear time', () => {
    const parser = new SseParser();
    const text = `data: {"text":"${'x'.repeat(6 * 1024 * 1024)}"}\n\n`;
    const started = performance.now();
    const messages: string[] = [];
    for (let i = 0; i < text.length; i += 1024) {
      for (const message of parser.push(text.slice(i, i + 1024))) messages.push(message.data);
    }
    expect(messages).toHaveLength(1);
    expect(messages[0]?.length).toBe(6 * 1024 * 1024 + 11);
    // Quadratic searching of the growing line took many seconds.
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('fails above the size limit, for a line without end and for a message of many lines', () => {
    const longLine = new SseParser(100);
    longLine.push('data: ' + 'x'.repeat(90));
    expect(() => longLine.push('x'.repeat(20))).toThrow(SseLimitError);
    const manyLines = new SseParser(100);
    for (let i = 0; i < 10; i++) manyLines.push('data: 0123456789\n');
    expect(() => manyLines.push('data: 0123456789\n')).toThrow(SseLimitError);
    // Comments and ended messages do not add up.
    const fine = new SseParser(100);
    for (let i = 0; i < 50; i++) expect(fine.push('data: 0123456789\n\n')).toHaveLength(1);
  });
});
