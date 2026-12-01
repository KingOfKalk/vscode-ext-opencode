// A Server-Sent Events line parser (SPEC-API-02): `data:`, `event:` and `id:` lines, an empty line
// ends a message, `:` lines (OpenCode's `: heartbeat`) are comments. Written by hand because the
// stream is read through `fetch` (it needs the Authorization header, which EventSource cannot set).

export interface SseMessage {
  /** The `data:` lines of the message, joined with a line feed. */
  data: string;
  /** The `event:` name, if the message had one. OpenCode sends none. */
  event?: string;
  /** The `id:` of the message or of an earlier one (the last event ID of the SSE standard). */
  id?: string;
}

export class SseParser {
  private buffer = '';
  private data: string[] = [];
  private event: string | undefined;
  private lastId: string | undefined;

  /** Feeds a chunk of text; returns the messages it completed, in order. */
  push(chunk: string): SseMessage[] {
    this.buffer += chunk;
    const messages: SseMessage[] = [];
    for (;;) {
      const end = lineEnd(this.buffer);
      if (end === undefined) break;
      const line = this.buffer.slice(0, end.start);
      this.buffer = this.buffer.slice(end.next);
      const message = this.line(line);
      if (message) messages.push(message);
    }
    return messages;
  }

  private line(line: string): SseMessage | undefined {
    if (line === '') {
      const data = this.data;
      const event = this.event;
      this.data = [];
      this.event = undefined;
      if (data.length === 0) return undefined;
      const message: SseMessage = { data: data.join('\n') };
      if (event !== undefined) message.event = event;
      if (this.lastId !== undefined) message.id = this.lastId;
      return message;
    }
    if (line.startsWith(':')) return undefined;
    const colon = line.indexOf(':');
    const name = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (name === 'data') this.data.push(value);
    else if (name === 'event') this.event = value;
    else if (name === 'id' && !value.includes('\0')) this.lastId = value;
    return undefined;
  }
}

/**
 * The first line terminator (`\r\n`, `\n` or `\r`) of the text. A `\r` at the very end waits for the
 * next chunk: it may be the first half of a `\r\n`.
 */
function lineEnd(text: string): { start: number; next: number } | undefined {
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '\n') return { start: i, next: i + 1 };
    if (char === '\r') {
      if (i === text.length - 1) return undefined;
      return { start: i, next: text[i + 1] === '\n' ? i + 2 : i + 1 };
    }
  }
  return undefined;
}
