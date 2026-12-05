// The matcher of session grants (SPEC-PERM-02, -03; #86): OpenCode's wildcard or a stricter one,
// never a broader one. A pattern that this matcher says covers a resource is one OpenCode's own
// matcher says covers it too; the reverse does not hold.
//
// OpenCode 2.4.1–2.4.3 (`probes-permissions`, and its code): the whole resource, case-sensitively,
// `*` any run of characters (`/`, spaces and line breaks included), `?` one UTF-16 code unit, and a
// trailing ` *` that may match nothing (`echo hi *` matches `echo hi` and `echo hi there`, not
// `echo high`). It turns `\` into `/` on both sides, and on some platforms it ignores case for
// some actions; here neither happens, which only ever matches less.
//
// Stricter than OpenCode, so that a broad grant does not reach further than the user can see:
// - a resource with a control, format or separator character (line breaks, NUL, bidi controls,
//   zero-width characters, lone surrogates) matches nothing, also not literally;
// - a resource that leaves the workspace or names a path from the root (a `..` segment, or one
//   that starts with `/`, `\`, `~` or a drive letter) matches only a pattern without wildcards
//   that equals it;
// - for every action other than `read` and `edit` (whose resources are paths OpenCode made
//   relative to the workspace), a resource with a shell metacharacter (`;`, `&`, `|`, a backtick,
//   `$`, `(`, `)`, `<`, `>`, `\`, `%`) matches only a pattern without wildcards that equals it: a
//   granted `npm test *` covers `npm test --watch`, not `npm test; rm -rf ~` nor `npm test $(…)`;
// - a resource or pattern longer than `MAX_PATTERN_LENGTH`, an empty one, and a request without
//   resources match nothing.
// No regular expression is built from a pattern: the match is a loop, linear in the resource for
// a pattern without `*` and at most resource × pattern with one.

/** A pattern is at most this long (UTF-16 units); a longer resource is never covered either. */
export const MAX_PATTERN_LENGTH = 4000;

/** Control (C0, DEL, C1), format (bidi, zero-width, BOM), lone surrogates, line and paragraph separators. */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

/** A `..` segment: between the start or end, `/`, `\` and blanks. */
const PARENT_SEGMENT = /(?:^|[/\\\s])\.\.(?:$|[/\\\s])/;

/** A path from the root, a drive or the home directory. */
const ROOTED = /^(?:[/\\~]|[A-Za-z]:)/;

/** What a shell reads as more than a word of the command. */
const SHELL_META = /[;&|`$()<>\\%]/;

/** The actions whose resources are paths relative to the workspace (2.4.1–2.4.3). */
const PATH_ACTIONS: ReadonlySet<string> = new Set(['read', 'edit']);

/** Whether `text` has a character no grant may match (or a pattern may hold). */
export function hasUnsafeCharacter(text: string): boolean {
  return UNSAFE.test(text);
}

/** Whether a pattern has a wildcard (`*` or `?`). */
export function hasWildcard(pattern: string): boolean {
  return pattern.includes('*') || pattern.includes('?');
}

/**
 * Whether a resource of `action` may be matched by a wildcard: not one with a `..` segment or a
 * rooted path, nor, for actions other than `read` and `edit`, one with a shell metacharacter.
 */
export function wildcardMayMatch(action: string, resource: string): boolean {
  if (PARENT_SEGMENT.test(resource) || ROOTED.test(resource)) return false;
  return PATH_ACTIONS.has(action) || !SHELL_META.test(resource);
}

/**
 * OpenCode's wildcard on raw strings (no `\` to `/`, case-sensitive): `*` any run, `?` one UTF-16
 * code unit, the rest literal, the whole string. The trailing ` *` rule is `covers`'.
 */
export function globMatch(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  // The last `*` seen, and where in the text its run would end next.
  let star = -1;
  let resume = 0;
  while (t < text.length) {
    const c = pattern[p];
    if (c === '*') {
      star = p++;
      resume = t;
    } else if (c !== undefined && (c === '?' || c === text[t])) {
      p++;
      t++;
    } else if (star >= 0) {
      // The run of the last `*` takes one more character.
      p = star + 1;
      t = ++resume;
    } else {
      return false;
    }
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

/**
 * Whether the pattern covers the resource of a request of `action`: OpenCode's wildcard (with its
 * trailing ` *`), within the stricter rules above.
 */
export function covers(action: string, pattern: string, resource: string): boolean {
  if (pattern === '' || resource === '') return false;
  if (pattern.length > MAX_PATTERN_LENGTH || resource.length > MAX_PATTERN_LENGTH) return false;
  if (hasUnsafeCharacter(pattern) || hasUnsafeCharacter(resource)) return false;
  if (!hasWildcard(pattern)) return pattern === resource;
  if (!wildcardMayMatch(action, resource)) return false;
  if (globMatch(pattern, resource)) return true;
  // OpenCode: a pattern that ends in ` *` also matches without that part (`( .*)?`).
  return pattern.endsWith(' *') && globMatch(pattern.slice(0, -2), resource);
}

/**
 * Whether a request of `action` with these resources is covered: it has resources, and every one
 * of them is covered by one of the patterns (a shell request has one resource per command).
 */
export function coversAll(
  action: string,
  patterns: readonly string[],
  resources: readonly string[],
): boolean {
  if (resources.length === 0 || patterns.length === 0) return false;
  return resources.every((resource) =>
    patterns.some((pattern) => covers(action, pattern, resource)),
  );
}

/** A pattern of wildcards and blanks only (`*`, `* *`, `?*`): it covers (nearly) every request. */
export function isBroad(pattern: string): boolean {
  return /^[\s*?]*$/.test(pattern);
}
