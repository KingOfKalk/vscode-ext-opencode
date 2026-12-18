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

/** A line or message above this size ends the stream: the server is broken or hostile. */
export const MAX_SSE_BYTES = 32 * 1024 * 1024;

export class SseLimitError extends Error {
  constructor(readonly limit: number) {
    super(`An event stream message is larger than ${String(limit)} characters`);
    this.name = 'SseLimitError';
  }
}

export class SseParser {
  /** The pieces of the line that has not ended yet, and their total length. */
  private pending: string[] = [];
  private pendingChars = 0;
  /** The last chunk ended with a \r: a \n at the start of the next one belongs to it. */
  private skipLineFeed = false;
  private data: string[] = [];
  private dataSize = 0;
  private event: string | undefined;
  private lastId: string | undefined;

  constructor(private readonly maxChars = MAX_SSE_BYTES) {}

  /**
   * No line or message has begun without ending: everything fed so far was returned as messages
   * or was a comment, such as a heartbeat (#266).
   */
  get between(): boolean {
    return (
      this.pending.length === 0 &&
      !this.skipLineFeed &&
      this.data.length === 0 &&
      this.event === undefined
    );
  }

  /**
   * Feeds a chunk of text; returns the messages it completed, in order. Throws `SseLimitError` if
   * a line or a message grows beyond the limit. The work is linear in the text: each chunk is
   * searched once, however long the line it belongs to.
   */
  push(chunk: string): SseMessage[] {
    const messages: SseMessage[] = [];
    let start = 0;
    if (this.skipLineFeed && chunk !== '') {
      if (chunk.charCodeAt(0) === 10) start = 1;
      this.skipLineFeed = false;
    }
    for (let i = start; i < chunk.length; i++) {
      const code = chunk.charCodeAt(i);
      if (code !== 10 && code !== 13) continue;
      const message = this.line(this.take(chunk.slice(start, i)));
      if (message) messages.push(message);
      if (code === 13) {
        if (chunk.charCodeAt(i + 1) === 10) i++;
        else if (i === chunk.length - 1) this.skipLineFeed = true;
      }
      start = i + 1;
    }
    if (start < chunk.length) {
      this.pending.push(chunk.slice(start));
      this.pendingChars += chunk.length - start;
      if (this.pendingChars > this.maxChars) throw new SseLimitError(this.maxChars);
    }
    return messages;
  }

  /** The line that ends with `last`. */
  private take(last: string): string {
    if (this.pending.length === 0) return last;
    this.pending.push(last);
    const line = this.pending.join('');
    this.pending = [];
    this.pendingChars = 0;
    return line;
  }

  private line(line: string): SseMessage | undefined {
    if (line === '') {
      const data = this.data;
      const event = this.event;
      this.data = [];
      this.dataSize = 0;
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
    if (name === 'data') {
      this.dataSize += value.length;
      if (this.dataSize > this.maxChars) throw new SseLimitError(this.maxChars);
      this.data.push(value);
    } else if (name === 'event') this.event = value;
    else if (name === 'id' && !value.includes('\0')) this.lastId = value;
    return undefined;
  }
}
