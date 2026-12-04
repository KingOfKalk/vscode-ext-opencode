// What the dev tools may write out of a string (SPEC-DIST-06, SPEC-PLAT-04): an identifier or a
// word from a closed list, never free text. Shared by the store dump and the protocol log, so
// neither has a way to let user content through a field it believes to be an ID.

/** The longest ID written in full; a longer one is cut and its length named. */
export const MAX_ID_LENGTH = 64;

/** What an ID or a type name looks like: no space, no slash, no quote, no control character. */
const ID = /^[A-Za-z0-9_.:-]+$/;

/** Shown for anything that is no ID: a string with other characters, or not a string. */
export const NOT_AN_ID = '?';

/**
 * An ID as the dev tools write it: `[A-Za-z0-9_.:-]` only, at most `MAX_ID_LENGTH` characters (a
 * longer one is cut, with its length). Anything else, including text with a space or a path
 * separator, and anything that is no string, becomes `?`.
 */
export function safeId(value: unknown): string {
  if (typeof value !== 'string' || value === '' || !ID.test(value)) return NOT_AN_ID;
  return value.length <= MAX_ID_LENGTH
    ? value
    : `${value.slice(0, MAX_ID_LENGTH)}...(${String(value.length)} characters)`;
}

/** A word of a closed list: itself if listed, else `other`. */
export function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | 'other' {
  return allowed.find((word) => word === value) ?? 'other';
}

/** A count: a non-negative integer, else 0. */
export function count(value: number): number {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}
