// "OpenCode Dev: Log Protocol Messages" (SPEC-DIST-06): one line per message between the extension
// host and the chat editors, in both directions: its type, the IDs it names and its size in bytes.
// Never a text, a payload or any other content (SPEC-PLAT-04): a line is built from an allowlist
// per message type, and every string in it passes `safeId`. The number of lines is bounded: a
// burst is counted, not written.
import type { ChatTap } from '../chat/editors';
import { DEV_MESSAGE_TYPE } from './messages';
import { count, oneOf, safeId } from './safe';

/** In front of every line, and in the dev bundle only: scripts/check-vsix.mjs looks for it. */
export const LOG_MARKER = 'oc-dev-protocol-log';

/** The most lines per window; the rest of a burst is counted. */
export const MAX_LINES = 50;
/** The window, in ms. */
export const WINDOW_MS = 1000;
/** The most message IDs written per line. */
const MAX_IDS = 5;

/** Host to webview. */
const TO_WEBVIEW = [
  'init',
  'patch',
  'theme',
  'focusInput',
  'addDraft',
  'run',
  'result',
  'paths',
  DEV_MESSAGE_TYPE,
  'mentionResults',
] as const;
/** Webview to host. */
const FROM_WEBVIEW = [
  'ready',
  'send',
  'cancel',
  'command',
  'copy',
  'stateSaved',
  'openLink',
  'loadOlder',
  'inputFocus',
  'pageFocus',
  'resolvePaths',
  'mentionQuery',
  'mentionPick',
] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The size of a message as VS Code sends it (JSON, UTF-8): `?` if it cannot be written as JSON. */
export function sizeOf(message: unknown): string {
  try {
    const json = JSON.stringify(message);
    return json === undefined ? '?' : String(Buffer.byteLength(json, 'utf8'));
  } catch {
    return '?';
  }
}

/** `key=value` for a field that is a string and an ID; nothing for a field that is missing. */
function field(name: string, value: unknown): string[] {
  return value === undefined ? [] : [`${name}=${safeId(value)}`];
}

/** `seq=n` for the number of a mention query or answer (#169). */
function seqOf(value: unknown): string[] {
  return typeof value === 'number' ? [`seq=${String(count(value))}`] : [];
}

/** `name=n` for a list: its length, never its items. */
function total(name: string, value: unknown): string[] {
  return Array.isArray(value) ? [`${name}=${String(count(value.length))}`] : [];
}

/** The IDs of a list of `{id}` records, the first `MAX_IDS`: `ids=a,b,c`. */
function ids(name: string, value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) return [];
  const shown = value
    .slice(0, MAX_IDS)
    .map((item) => safeId(isRecord(item) ? item.id : undefined))
    .join(',');
  return [`${name}=${shown}${value.length > MAX_IDS ? ',...' : ''}`];
}

/**
 * What a line says about a message, per type: the IDs, the enum values and the counts that
 * identify it. A field that is not listed here is not in the line, whatever it holds.
 */
function details(type: string, message: Record<string, unknown>): string[] {
  switch (type) {
    case 'init':
      return [
        ...field('session', message.sessionID),
        ...total('messages', message.messages),
        ...ids('ids', message.messages),
      ];
    case 'patch':
      return [
        ...total('messages', message.messages),
        ...ids('ids', message.messages),
        ...total('order', message.order),
      ];
    case 'theme':
      return field('theme', message.theme);
    case 'run':
      return [...field('action', message.action), ...field('block', message.block)];
    case 'result':
      return [
        ...field('action', message.action),
        ...(typeof message.ok === 'boolean' ? [`ok=${String(message.ok)}`] : []),
        ...field('form', message.form),
      ];
    // SPEC-CHAT-12: the message and how many paths; never a path (model output).
    case 'paths':
      return [...field('message', message.messageID), ...total('paths', message.paths)];
    case DEV_MESSAGE_TYPE:
      return field('action', message.action);
    case 'send':
    case 'cancel':
    case 'loadOlder':
      return field('session', message.sessionID);
    case 'command':
      return [
        ...field('session', message.sessionID),
        ...field('command', message.command),
        ...field('block', message.block),
        ...field('message', message.message),
        ...field('request', message.request),
        ...total('requests', message.requests),
        ...total('step', message.step),
        // SPEC-PERM-05: the form, and how many fields the answer has; never a value or a reason.
        ...field('form', message.form),
        ...(isRecord(message.answer)
          ? [`answers=${String(count(Object.keys(message.answer).length))}`]
          : []),
      ];
    case 'stateSaved':
      return field('session', isRecord(message.state) ? message.state.sessionID : undefined);
    case 'resolvePaths':
      return [
        ...field('session', message.sessionID),
        ...field('message', message.messageID),
        ...total('paths', message.paths),
      ];
    case 'inputFocus':
    case 'pageFocus':
      return typeof message.focused === 'boolean' ? [`focused=${String(message.focused)}`] : [];
    // SPEC-CHAT-09 (#169): the number and how many entries; never a query, a path or a name.
    case 'mentionQuery':
    case 'mentionPick':
      return [...field('session', message.sessionID), ...seqOf(message.seq)];
    case 'mentionResults':
      return [...seqOf(message.seq), ...total('entries', message.entries)];
    default:
      return [];
  }
}

/**
 * The line of one message: `<direction> <type> <IDs, counts> bytes=<size>`. The direction is
 * `to-webview` or `from-webview`; a type that is not in the protocol is `unknown`.
 */
export function describe(
  direction: 'to-webview' | 'from-webview',
  message: unknown,
  sessionID: string,
): string {
  const known = direction === 'to-webview' ? TO_WEBVIEW : FROM_WEBVIEW;
  const record = isRecord(message) ? message : {};
  const type = oneOf(record.type, known);
  const own = type === 'other' ? 'unknown' : type;
  return [
    `[${LOG_MARKER}]`,
    direction,
    own,
    `chat=${safeId(sessionID)}`,
    ...(own === 'unknown' ? [] : details(own, record)),
    `bytes=${sizeOf(message)}`,
  ].join(' ');
}

/** The protocol log: off until `toggle()`; `write` gets each line (the OpenCode log). */
export class ProtocolLog implements ChatTap {
  private on = false;
  private windowStart = 0;
  private lines = 0;
  private skipped = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly write: (line: string) => void) {}

  get enabled(): boolean {
    return this.on;
  }

  /** Turns the log on or off; returns whether it is on. */
  toggle(): boolean {
    this.on = !this.on;
    if (!this.on) this.flush();
    return this.on;
  }

  toWebview(sessionID: string, message: unknown): void {
    this.record('to-webview', sessionID, message);
  }

  fromWebview(sessionID: string, message: unknown): void {
    this.record('from-webview', sessionID, message);
  }

  dispose(): void {
    this.on = false;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private record(
    direction: 'to-webview' | 'from-webview',
    sessionID: string,
    message: unknown,
  ): void {
    if (!this.on) return;
    const now = Date.now();
    if (now - this.windowStart >= WINDOW_MS) {
      this.flush();
      this.windowStart = now;
    }
    if (this.lines >= MAX_LINES) {
      // Counted, not described: no size is computed for a message that is not written.
      this.skipped++;
      this.timer ??= setTimeout(() => this.flush(), WINDOW_MS);
      return;
    }
    this.lines++;
    this.write(describe(direction, message, sessionID));
  }

  /** Writes how many messages the limit left out, and starts a new window. */
  private flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.skipped > 0) {
      this.write(
        `[${LOG_MARKER}] ${String(this.skipped)} more messages not written (limit: ${String(MAX_LINES)} lines per second)`,
      );
    }
    this.skipped = 0;
    this.lines = 0;
    this.windowStart = 0;
  }
}
