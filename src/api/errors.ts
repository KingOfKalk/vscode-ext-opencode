// The error of every failed OpenCode call (SPEC-API-01): the HTTP status (0 if there was none), the
// error type OpenCode names in the body (`_tag`, `type` or `name`, the first one present), a
// message for the user and the decoded body for the debug log.
export class OpenCodeError extends Error {
  constructor(
    /** The HTTP status; 0 for a call that got no response (network error, timeout, abort). */
    readonly status: number,
    /** `SessionBusyError`, `provider.invalid-request`, ...; `NetworkError` and `TimeoutError` have no status. */
    readonly type: string,
    message: string,
    /** The decoded body (JSON, or the text if it is none). Never shown to the user; debug log only. */
    readonly raw: unknown,
  ) {
    super(message);
    this.name = 'OpenCodeError';
  }
}

/** The error type of a response body: `_tag`, `type` or `name`, whichever is a string first. */
export function errorType(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  for (const key of ['_tag', 'type', 'name']) {
    const value = (body as Record<string, unknown>)[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return undefined;
}

/** The message of a response body, or `fallback`. */
export function errorMessage(body: unknown, fallback: string): string {
  if (typeof body === 'object' && body !== null) {
    const { message } = body as Record<string, unknown>;
    if (typeof message === 'string' && message !== '') return message;
  }
  return typeof body === 'string' && body.trim() !== '' ? body.trim().slice(0, 500) : fallback;
}

/** The error type OpenCode gives a call on a session that works. */
export const BUSY_ERROR = 'SessionBusyError';

/**
 * `SessionBusyError` (409): the session itself works, so OpenCode refuses the call. Stage, clear
 * and commit of a revert answer so while the session runs (2.4.1–2.4.3, `probes-review` "P3, P6
 * (SPEC-CHG-01, FR-CHG-20)"), a parent whose child works does not (P6). Every route's
 * `SessionBusyError` is one, so a caller tells it apart without reading the type (SPEC-CHG-07,
 * FR-CHG-20: "Stop the agent first to revert.").
 */
export class BusyError extends OpenCodeError {
  constructor(
    message: string,
    raw: unknown,
    /** The session OpenCode names as busy, if the body names one. */
    readonly sessionID?: string,
  ) {
    super(409, BUSY_ERROR, message, raw);
    this.name = 'BusyError';
  }
}
