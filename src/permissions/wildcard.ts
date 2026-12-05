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
//   that equals it. For actions other than `read` and `edit` this holds for every word of the
//   resource, a word starting after a blank, `=`, `:` or a quote: `cat /etc/shadow`,
//   `cat ~/.ssh/id_rsa`, `npm test --prefix=../other` and `cat "../x"` are never covered by
//   `cat *` or `npm test *`;
// - for every action other than `read` and `edit` (whose resources are paths OpenCode made
//   relative to the workspace), a resource with a shell metacharacter (`;`, `&`, `|`, a backtick,
//   `$`, `(`, `)`, `<`, `>`, `\`, `%`, and the braces of brace expansion) matches only a pattern
//   without wildcards that equals it: a granted `npm test *` covers `npm test --watch`, not
//   `npm test; rm -rf ~`, `npm test $(…)` nor `cat {/,}etc/shadow` under `cat *`;
// - a resource or pattern longer than `MAX_PATTERN_LENGTH`, an empty one, and a request without
//   resources match nothing.
// A shell request is checked against its whole command too (grants.ts): OpenCode leaves parts of
// it out of `resources` (`cd`, declarations such as `export X=1;`). A shell pattern or command
// that starts with a command runner, shell or interpreter (`env`, `sh`, `python3`; OpenCode gives
// them arity 1) is never granted or covered (`startsWithRunner`).
// No regular expression is built from a pattern: the match is a loop, linear in the resource for
// a pattern without `*` and at most resource × pattern with one.

/** A pattern is at most this long (UTF-16 units); a longer resource is never covered either. */
export const MAX_PATTERN_LENGTH = 4000;

/**
 * Control (C0, DEL, C1), format (bidi, zero-width, BOM), lone surrogates, line and paragraph
 * separators, and the other default-ignorable characters (variation selectors, Hangul fillers): the
 * characters the permission card shows as escapes (`HIDDEN` of webview/permission.tsx, #138).
 */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/** A `..` segment of a path: between the start or end, `/`, `\` and blanks. */
const PARENT_SEGMENT = /(?:^|[/\\\s])\.\.(?:$|[/\\\s])/;

/** A path from the root, a drive or the home directory. */
const ROOTED = /^(?:[/\\~]|[A-Za-z]:)/;

/** A `..` segment in any word of a command: a word starts after a blank, `=`, `:` or a quote. */
const PARENT_IN_WORD = /(?:^|[/\\\s=:'"])\.\.(?:$|[/\\\s'"])/;

/**
 * A word of a command that is a path from the root, a drive or the home directory, also glued to a
 * short option (`-C/tmp`): stricter than needed, an option with a relative path is caught too.
 */
const ROOTED_WORD = /(?:^|[\s=:'"])(?:-[A-Za-z0-9-]*)?(?:[/\\~]|[A-Za-z]:)/;

/** What a shell reads as more than a word of the command. */
export const SHELL_META = /[;&|`$()<>\\%{}]/;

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
 * rooted path (for actions other than `read` and `edit`: in any of its words), nor, for actions
 * other than `read` and `edit`, one with a shell metacharacter.
 */
export function wildcardMayMatch(action: string, resource: string): boolean {
  if (PARENT_SEGMENT.test(resource) || ROOTED.test(resource)) return false;
  if (PATH_ACTIONS.has(action)) return true;
  return (
    !SHELL_META.test(resource) && !PARENT_IN_WORD.test(resource) && !ROOTED_WORD.test(resource)
  );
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

/**
 * A pattern that covers (nearly) every request of its action: it has a wildcard and no other
 * character than wildcards, blanks, dots and slashes (`*`, `* *`, `?*`, `*.*`, `./*`).
 */
export function isBroad(pattern: string): boolean {
  return /[*?]/.test(pattern) && /^[\s*?/\\.]*$/.test(pattern);
}

/** Literal words of a shell pattern: no blank, quote, wildcard, backslash or brace. */
const LITERAL_WORDS = /^[^\s"'`*?\\{}]+(?: [^\s"'`*?\\{}]+)*$/;

/**
 * Commands that run another command, a shell, a script or code they are given (#86): OpenCode
 * gives them arity 1, so `env sh p.sh` is one resource that `env *` covers. No shell grant names
 * one, and no shell request that starts with one is covered.
 */
const RUNNERS: ReadonlySet<string> = new Set([
  '!',
  '.',
  'awk',
  'bash',
  'builtin',
  'bun',
  'bunx',
  'busybox',
  'chroot',
  'cmd',
  'command',
  'coproc',
  'csh',
  'dash',
  'deno',
  'doas',
  'env',
  'eval',
  'exec',
  'fish',
  'flock',
  'gawk',
  'ionice',
  'ksh',
  'lua',
  'mawk',
  'nawk',
  'nice',
  'node',
  'nodejs',
  'nohup',
  'npx',
  'osascript',
  'perl',
  'php',
  'pnpx',
  'powershell',
  'pwsh',
  'python',
  'ruby',
  'script',
  'setsid',
  'sh',
  'source',
  'ssh',
  'stdbuf',
  'su',
  'sudo',
  'tcsh',
  'time',
  'timeout',
  'unbuffer',
  'watch',
  'xargs',
  'zsh',
]);

/**
 * The name a command word runs as, for `RUNNERS`: without quotes and backslashes, its base name
 * (after the last `/` or `\`), in lower case (stricter than the shell on a case-sensitive file
 * system), without an `.exe`, `.cmd`, `.bat` or `.com` ending and without a version at its end
 * (`python3.12`, `node22`, `pwsh-7` → `python`, `node`, `pwsh`). `.` stays `.`.
 */
export function commandName(word: string): string {
  const parts = word.replace(/["']/g, '').split(/[/\\]/);
  const base = (parts.at(-1) ?? '').toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/, '');
  const name = base.replace(/[-_.]?[\d.]+$/, '');
  return name === '' ? base : name;
}

/**
 * Whether a shell command or pattern starts with a word no grant may cover: a command runner,
 * shell, script loader or interpreter (`RUNNERS`, by `commandName`), a variable assignment
 * (`X=1 …`), or a word without a name (empty, or only digits and dots other than `.`).
 */
export function startsWithRunner(command: string): boolean {
  const [first = ''] = command.trimStart().split(/\s/, 1);
  if (first.includes('=')) return true;
  const name = commandName(first);
  return RUNNERS.has(name) || (name !== '.' && /^[\d.]*$/.test(name));
}

/**
 * Whether "Allow for this session" may grant a shell pattern (#86): one without a wildcard (it
 * covers only the same command), or literal words and a single trailing ` *` (`npm test *`: the
 * command with any arguments). Not `*`, `"*" *`, `*"" *`, `git "*" *` or `{env,} *`: their reach
 * is not what the card seems to say. Never one that starts with a command runner (`env *`,
 * `sh *`, `python3 *`; `startsWithRunner`).
 */
export function isNarrowShellPattern(pattern: string): boolean {
  if (startsWithRunner(pattern)) return false;
  if (!hasWildcard(pattern)) return true;
  return pattern.endsWith(' *') && LITERAL_WORDS.test(pattern.slice(0, -2));
}
