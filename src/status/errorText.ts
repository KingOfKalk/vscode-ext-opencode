// Error text of an MCP server or of a failed read, made safe to show in the Status view
// (SPEC-CFG-08). OpenCode cuts none of it (50,000 characters seen, #426 P3) and the text repeats
// what the user configured: the arguments of a command that was not found (`--token=…`), the whole
// URL of an invalid one, the stderr of a process and the body of an HTTP error. So it is redacted
// (`redact`: `Bearer …`, `?token=`, `password=`, URL user info, provider keys and the like), its
// hidden characters become escapes, and it is cut. Redaction goes first and on the whole text:
// cutting first could split a secret into a piece no pattern knows. Only a text that is very much
// longer than anything shown is cut before, because every pattern runs in linear time but the
// text is shown at 500 characters. No VS Code API here.
import { OpenCodeError } from '../api/errors';
import { redact } from '../log/redact';
import { escapeHidden } from '../ui/safeText';

/** The tooltip of a server shows at most this many characters of its error (SPEC-CFG-08). */
export const ERROR_LENGTH = 500;
/** A reason in a message above the tree is shorter. */
export const REASON_LENGTH = 200;
/** Of a longer text only this much is looked at: what is shown is the start of it. */
const INPUT_LENGTH = 20_000;

/** A newline stays one in a tooltip; every other hidden character shows as an escape. */
const TOKEN = /\r\n|[\s\S]/gu;

/**
 * `raw` redacted, plain (hidden characters as escapes, line breaks kept), cut to `max` UTF-16
 * units with "…", never inside a surrogate pair. Doing it twice changes nothing.
 */
export function cleanError(raw: string, max = ERROR_LENGTH): string {
  const redacted = redact(raw.length > INPUT_LENGTH ? raw.slice(0, INPUT_LENGTH) : raw);
  let shown = '';
  for (const match of redacted.matchAll(TOKEN)) {
    const part = match[0] === '\r\n' || match[0] === '\n' ? '\n' : escapeHidden(match[0]);
    if (shown.length + part.length > max) return `${shown}…`;
    shown += part;
  }
  return shown;
}

/**
 * Why a read failed, for the message above the tree: the type OpenCode names and its message,
 * cleaned and cut, on one line.
 */
export function cleanReason(error: unknown): string {
  const text =
    error instanceof OpenCodeError
      ? `${error.type}: ${error.message}`
      : error instanceof Error
        ? error.message
        : String(error);
  return cleanError(text, REASON_LENGTH).replace(/\n/g, ' ');
}
