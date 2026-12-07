// Text from outside the extension (what OpenCode answers, a server's error message) shown in a
// VS Code notification or Quick Pick, where VS Code would draw some of it: `[x](command:…)` as a
// link that runs a command, `$(name)` as an icon (SPEC-PERM-09, SPEC-API-01; #173). The text shows
// with its hidden characters as escapes, as on the permission card (`\n`, `\u{202E}`), and is cut
// after a number of characters of the escaped text, never inside a surrogate pair, with "…".

/**
 * Control (C0, DEL, C1), format (bidi, zero-width, BOM, tags), lone surrogates, line and paragraph
 * separators and the other default-ignorable characters: `HIDDEN` of webview/permission.tsx.
 */
const HIDDEN = /^[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]$/u;

const ESCAPES: Readonly<Record<string, string>> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

/** How a character shows: `\n`, `\r`, `\t`, `\u{202E}` for a hidden one, else itself. */
export function escapeHidden(char: string): string {
  if (!HIDDEN.test(char)) return char;
  const code = char.codePointAt(0) ?? 0;
  return ESCAPES[char] ?? `\\u{${code.toString(16).toUpperCase().padStart(4, '0')}}`;
}

/** The number of code points of a text (a lone surrogate counts as one). */
export function codePoints(text: string): number {
  return [...text].length;
}

/**
 * The text cut into the parts `token` matches (it must match every code point), each shown as
 * `piece` makes it, as long as the shown text stays within `max` UTF-16 units; then "…". `cut` is
 * the number of code points not shown.
 */
export function capText(
  text: string,
  max: number,
  token: RegExp,
  piece: (part: string) => string,
): { text: string; cut: number } {
  let shown = '';
  for (const match of text.matchAll(token)) {
    const part = piece(match[0]);
    if (shown.length + part.length > max) {
      return { text: `${shown}…`, cut: codePoints(text.slice(match.index)) };
    }
    shown += part;
  }
  return { text: shown, cut: 0 };
}

/**
 * The codicon syntax VS Code draws as an icon in a Quick Pick (`$(name)`, `$(name~spin)`), or one
 * code point: the parts `pickText` shows one by one.
 */
const PICK_TOKEN = /\$\([A-Za-z0-9-]+(?:~[A-Za-z]+)?\)|[\s\S]/gu;

/**
 * Untrusted text for a Quick Pick label, description, detail or separator (the saved approvals,
 * SPEC-PERM-09; file names of Send to OpenCode, SPEC-CHAT-09): hidden characters as escapes
 * (`escapeHidden`), codicons as text (a backslash before one makes it text, and a backslash already
 * there stays one), cut once the shown text would pass `max` UTF-16 units (never inside a surrogate
 * pair), so 500 hidden characters do not become a label of 4,500. `cut` is the number of code
 * points not shown.
 */
export function pickText(text: string, max: number): { text: string; cut: number } {
  return capText(text, max, PICK_TOKEN, (part) =>
    part.length > 2 && part.startsWith('$(') ? `\\${part}` : escapeHidden(part),
  );
}

/** A notification shows at most this many characters of a text from outside. */
export const NOTIFY_LENGTH = 200;

/** `$(` (an icon) or one code point. */
const NOTIFY_TOKEN = /\$\(|[\s\S]/gu;

/**
 * Text from outside for a notification (`showWarningMessage` and the like): at most `max`
 * characters, hidden characters as escapes, no link (`[` and `]` show as `［` and `］`, so no
 * `[x](command:…)` forms) and no icon (`$(` shows as `\$(`).
 */
export function notifyText(text: string, max = NOTIFY_LENGTH): string {
  return capText(text, max, NOTIFY_TOKEN, (part) => {
    if (part === '$(') return '\\$(';
    if (part === '[') return '［';
    if (part === ']') return '］';
    return escapeHidden(part);
  }).text;
}

/** An error type (`_tag` of OpenCode, an error's name) as plain as a log or a notification takes. */
const TYPE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** The error type if it is a plain one, else "Error". */
export function safeType(type: unknown): string {
  return typeof type === 'string' && TYPE.test(type) ? type : 'Error';
}

/** One hidden character anywhere in a text (the class of `HIDDEN`). */
const HAS_HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/**
 * Whether a text has a hidden character (`HIDDEN`: control, bidi, zero-width, a Unicode tag of the
 * U+E0000 block, a lone surrogate, ...): a name with one can show as another name, or carry text
 * nobody sees (the @-mentions drop such names, SPEC-CHAT-09, #169).
 */
export function hasHidden(text: string): boolean {
  return HAS_HIDDEN.test(text);
}
