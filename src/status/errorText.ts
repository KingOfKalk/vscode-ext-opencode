// Error text of an MCP server or of a failed read, made safe to show in the Status view
// (SPEC-CFG-08). OpenCode cuts none of it (50,000 characters seen, #426 P3) and the text repeats
// what the user configured: the arguments of a command that was not found (`--token abc`, no `=`
// for a pattern to hold on to), the whole URL of an invalid one (its path can be the token), the
// stderr of a process and the body of an HTTP error. So, in this order: the home folder becomes
// `~`; the two shapes OpenCode builds from the configuration lose what is not needed (the
// arguments of `ChildProcess.spawn (<command> <arguments>)`, everything but the origin of
// `Invalid MCP server URL: <url>`); the rest is redacted (`redact`: `Bearer …`, `?token=`,
// `password=`, URL user info, provider keys and the like); hidden characters become escapes; and it
// is cut. Redaction goes first and on the whole text: cutting first could split a secret into a
// piece no pattern knows. Only a text that is very much longer than anything shown is cut before,
// because every pattern runs in linear time but the text is shown at 500 characters. No VS Code
// API here.
import { homedir } from 'node:os';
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
 * The home folder as a pattern: both separators (and a doubled one, as JSON writes `\\`), the
 * case of a Windows drive path, and only a whole folder name: `/home/al` is not the start of
 * `/home/alice`. `undefined` for a home that would match everything or nothing.
 */
function homePattern(home: string): RegExp | undefined {
  const parts = home.split(/[\\/]+/).filter((part) => part !== '');
  if (parts.length === 0) return undefined;
  const windows = /^[A-Za-z]:/.test(home) || home.includes('\\');
  const escaped = parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const lead = home.startsWith('/') || home.startsWith('\\') ? '[\\\\/]+' : '';
  return new RegExp(`${lead}${escaped.join('[\\\\/]+')}(?![\\w-]|\\.\\w)`, windows ? 'gi' : 'g');
}

/** `~` for the home folder, so a path does not name the user. */
function shortenHome(text: string, home: string): string {
  const pattern = homePattern(home);
  return pattern === undefined ? text : text.replace(pattern, '~');
}

/**
 * `NotFound: ChildProcess.spawn (uvx server --token abc)`: the command stays, its arguments (which
 * can hold any secret, with or without `=`) become "…".
 */
function dropArguments(text: string): string {
  return text.replace(/ChildProcess\.spawn \(([^\r\n]*)/g, (_all, rest: string) => {
    const close = rest.lastIndexOf(')');
    const inner = close >= 0 ? rest.slice(0, close) : rest;
    const tail = close >= 0 ? rest.slice(close) : ')';
    const split = /^(\S*)\s+(\S[\s\S]*)$/.exec(inner.trim());
    return split === null
      ? `ChildProcess.spawn (${inner.trim()}${tail}`
      : `ChildProcess.spawn (${split[1] ?? ''} …${tail}`;
  });
}

/**
 * `Invalid MCP server URL: https://user:pw@host:8443/sse/token?x=y`: only `https://host:8443` stays.
 * A text that is no URL becomes "…".
 */
function dropUrlPath(text: string): string {
  return text.replace(
    /(Invalid MCP server URL:[ \t]*)([^\r\n]*)/gi,
    (_all, lead: string, url: string) => {
      if (url.trim() === '') return lead + url;
      const origin = /^([a-z][a-z0-9+.-]*:\/\/)(?:[^/?#\s]*@)?([^/?#\s]*)/i.exec(url);
      return `${lead}${origin === null ? '…' : `${origin[1] ?? ''}${origin[2] ?? ''}`}`;
    },
  );
}

/**
 * `raw` redacted, plain (hidden characters as escapes, line breaks kept), cut to `max` UTF-16
 * units with "…", never inside a surrogate pair. Doing it twice changes nothing. `home` is the
 * home folder shown as `~`.
 */
export function cleanError(raw: string, max = ERROR_LENGTH, home: string = homedir()): string {
  const input = raw.length > INPUT_LENGTH ? raw.slice(0, INPUT_LENGTH) : raw;
  const redacted = redact(dropUrlPath(dropArguments(shortenHome(input, home))));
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
