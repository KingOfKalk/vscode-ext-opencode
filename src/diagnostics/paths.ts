// Path shortening for the bug report (NFR-REL-06): the home folder, the workspace folders and the
// extension storage are replaced by short names, and so is the host of a remote, so the report does
// not show the user name, the folder layout or the machine. Pure: plain strings in, a string out.

export interface PathRoot {
  /** An absolute path: POSIX (`/home/alice`), Windows (`C:\Users\alice`) or UNC (`\\server\share`). */
  readonly path: string;
  /** What it becomes: `~`, `<workspace>`, `<storage>`. */
  readonly label: string;
}

/** What the host of a remote becomes. */
export const REMOTE_LABEL = '<remote>';

/** A Windows path: a drive letter or UNC. Windows compares paths without case. */
const WINDOWS = /^(?:[A-Za-z]:[\\/]|\\\\)/;

/** A character that continues a name: the root then only starts a longer name (`/home/al` in `/home/alice`). */
const NAME_CHAR = String.raw`[\p{L}\p{N}_-]`;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, String.raw`\$&`);

/**
 * The host of a remote: the authority of a `vscode-remote:` URI (`ssh-remote%2Bhost`), and a
 * remote authority as VS Code writes it (`ssh-remote+host`, `dev-container+7b22…`).
 */
const REMOTE_AUTHORITY = [
  /\b(vscode-remote:\/\/)[^\s/?#"'`]+/gi,
  /\b((?:ssh-remote|dev-container|attached-container|wsl|codespaces|tunnel|k8s-container)(?:\+|%2B))[^\s/?#"'`,;]+/gi,
];

/** A path without trailing separators, but `/` and `C:\` stay as they are. */
function trimmed(path: string): string {
  const cut = path.replace(/[\\/]+$/, '');
  return cut === '' || /^[A-Za-z]:$/.test(cut) ? path : cut;
}

/** `%XX` of each UTF-8 byte of `char`, upper case. */
function percent(char: string): string {
  return [...new TextEncoder().encode(char)]
    .map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`)
    .join('');
}

/**
 * The path of a URI as VS Code's `Uri.toString()` writes it: every character but `A-Z a-z 0-9 - .
 * _ ~ /` as `%XX` of its UTF-8 bytes (a space `%20`, `(` `%28`, `ü` `%C3%BC`, a drive's `:` `%3A`).
 */
export function uriEncoded(path: string): string {
  return [...path]
    .map((char) => (/^[A-Za-z0-9\-._~/]$/.test(char) ? char : percent(char)))
    .join('');
}

/**
 * The spellings of a path that logs use: as it is; for Windows with `/` for `\`, with `\\` (JSON)
 * and as the path of a `file:` URI (`/c:/Users/…`, `/C:/Users/…`); and each spelling without `\`
 * percent-encoded as `encodeURI` writes it and as VS Code's `Uri.toString()` does (`/c%3A/…`).
 */
export function spellings(path: string): string[] {
  const found = new Set([path]);
  if (WINDOWS.test(path)) {
    const slashed = path.replace(/\\/g, '/');
    found.add(slashed);
    found.add(path.replace(/\\/g, '\\\\'));
    const drive = /^([A-Za-z]):(\/.*)?$/.exec(slashed);
    if (drive) {
      const letter = drive[1] ?? '';
      const rest = drive[2] ?? '';
      found.add(`/${letter.toLowerCase()}:${rest}`);
      found.add(`/${letter}:${rest}`);
    }
  }
  for (const each of [...found]) {
    if (each.includes('\\')) continue;
    found.add(encodeURI(each));
    found.add(uriEncoded(each));
  }
  return [...found];
}

/** Too short to replace safely: a file system root, a drive, or no path at all. */
function tooShort(path: string): boolean {
  return path.length < 3 || /^[A-Za-z]:[\\/]?$/.test(path) || /^[\\/]+$/.test(path);
}

/** A pattern of `text` whose letters match in any case. */
function anyCase(text: string): string {
  return [...text]
    .map((char) =>
      char.toLowerCase() !== char.toUpperCase()
        ? `[${escape(char.toLowerCase())}${escape(char.toUpperCase())}]`
        : escape(char),
    )
    .join('');
}

/**
 * Replaces each root in `text` by its label, the longest spelling first, so a workspace inside the
 * home folder becomes `<workspace>`, not `~/…`. A root matches only up to a whole path segment:
 * `/home/al` does not shorten `/home/alice` (nor `/home/al%C3%BC`). A spelling that starts with a
 * drive letter matches only where no letter or digit comes before it (`XC:\…` is no path of `C:\`);
 * one that starts with `/` or `\` matches anywhere, so the path of a `vscode-remote://…` URI is
 * shortened too. Windows paths and every `%XX` match in any case. The host of a remote becomes
 * `<remote>` first.
 */
export function shortenPaths(text: string, roots: readonly PathRoot[]): string {
  return pathShortener(roots)(text);
}

/** `shortenPaths` for many texts: the pattern is built once. */
export function pathShortener(roots: readonly PathRoot[]): (text: string) => string {
  const variants: { spelling: string; label: string; windows: boolean }[] = [];
  for (const root of roots) {
    const path = trimmed(root.path);
    if (tooShort(path)) continue;
    const windows = WINDOWS.test(path);
    for (const spelling of spellings(path)) variants.push({ spelling, label: root.label, windows });
  }
  variants.sort((a, b) => b.spelling.length - a.spelling.length);
  const labels = new Map<string, string>();
  const parts = variants.map((variant, index) => {
    labels.set(`p${String(index)}`, variant.label);
    const body = variant.windows
      ? anyCase(variant.spelling)
      : variant.spelling
          .split(/(%[0-9A-F]{2})/)
          .map((piece, at) => (at % 2 === 1 ? anyCase(piece) : escape(piece)))
          .join('');
    const before = /^[A-Za-z]:/.test(variant.spelling) ? `(?<!${NAME_CHAR})` : '';
    return `(?<p${String(index)}>${before}${body})`;
  });
  const pattern =
    parts.length === 0
      ? undefined
      : new RegExp(`(?:${parts.join('|')})(?!${NAME_CHAR}|\\.${NAME_CHAR}|%[0-9A-Fa-f]{2})`, 'gu');
  return (text) => {
    // The host first: a path after it then still starts with its `/`.
    let result = text;
    for (const remote of REMOTE_AUTHORITY) result = result.replace(remote, `$1${REMOTE_LABEL}`);
    if (!pattern) return result;
    return result.replace(pattern, (...args: unknown[]) => {
      const groups = args.at(-1) as Record<string, string | undefined>;
      for (const [name, label] of labels) {
        if (groups[name] !== undefined) return label;
      }
      return String(args[0]);
    });
  };
}
