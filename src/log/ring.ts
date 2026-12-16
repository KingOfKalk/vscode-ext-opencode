// The tails of the two log channels for the bug report (NFR-REL-06, SPEC-PLAT-04): VS Code cannot
// read a `LogOutputChannel` back, so the extension keeps the last lines of "OpenCode" and of
// "OpenCode Server" in memory, from activation on. Only lines that are already redacted come in:
// the `Logger` redacts before its sink, and the server lines are redacted before their channel.
// Nothing is written to disk. No VS Code API here.
import type { LogSink } from './logger';

/** The lines each tail keeps; the oldest goes first. */
export const RING_LINES = 2_000;
/** A longer line is cut to this many characters, with a note of how many were left out. */
export const RING_LINE_CHARS = 2_000;

export type RingLevel = keyof LogSink;

/** `vscode.LogLevel` of each level: Trace 1, Debug 2, Info 3, Warning 4, Error 5 (Off is 0). */
const LEVEL_NUMBER: Record<RingLevel, number> = { trace: 1, debug: 2, info: 3, warn: 4, error: 5 };

export interface RingLine {
  /** Milliseconds since the epoch. */
  readonly at: number;
  readonly level: RingLevel;
  readonly text: string;
}

export interface RingOptions {
  lines?: number;
  lineChars?: number;
  now?: () => number;
}

/** One line of at most `max` characters, never ending in half a surrogate pair. */
export function cutLine(line: string, max: number): string {
  if (line.length <= max) return line;
  let end = max;
  const last = line.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${line.slice(0, end)} … [${String(line.length - end)} more characters]`;
}

/** A ring buffer of the last lines of one channel. */
export class LogRing {
  private readonly capacity: number;
  private readonly lineChars: number;
  private readonly now: () => number;
  private readonly entries: RingLine[] = [];
  /** Where the next line goes once the ring is full. */
  private next = 0;
  private droppedLines = 0;

  constructor(options: RingOptions = {}) {
    this.capacity = Math.max(1, options.lines ?? RING_LINES);
    this.lineChars = Math.max(1, options.lineChars ?? RING_LINE_CHARS);
    this.now = options.now ?? Date.now;
  }

  /** Adds a message; a message of several lines (an error with its stack) adds each line. */
  push(level: RingLevel, message: string): void {
    const at = this.now();
    for (const line of message.split(/\r?\n/)) {
      const entry: RingLine = { at, level, text: cutLine(line, this.lineChars) };
      if (this.entries.length < this.capacity) {
        this.entries.push(entry);
        continue;
      }
      this.entries[this.next] = entry;
      this.next = (this.next + 1) % this.capacity;
      this.droppedLines++;
    }
  }

  /** The lines it holds, oldest first. */
  lines(): RingLine[] {
    return [...this.entries.slice(this.next), ...this.entries.slice(0, this.next)];
  }

  /** The lines that went to make room since activation. */
  get dropped(): number {
    return this.droppedLines;
  }
}

/**
 * A sink that writes to `sink` and keeps a copy of each line in `ring`, as far as the channel shows
 * it: `threshold` is the channel's `vscode.LogLevel` (Off 0 keeps nothing).
 */
export function teeSink(sink: LogSink, ring: LogRing, threshold: () => number): LogSink {
  const write =
    (level: RingLevel) =>
    (message: string): void => {
      sink[level](message);
      if (shows(threshold(), level)) ring.push(level, message);
    };
  return {
    trace: write('trace'),
    debug: write('debug'),
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
  };
}

/** Whether a channel at log level `threshold` shows a line of `level`. */
export function shows(threshold: number, level: RingLevel): boolean {
  return threshold > 0 && LEVEL_NUMBER[level] >= threshold;
}
