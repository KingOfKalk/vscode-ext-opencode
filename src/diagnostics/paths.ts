// Path shortening for the bug report (NFR-REL-06): the home folder, the workspace folders and the
// extension storage are replaced by short names, so the report does not show the user name or the
// folder layout. Pure: plain strings in, a string out.

export interface PathRoot {
  /** An absolute path: POSIX (`/home/alice`), Windows (`C:\Users\alice`) or UNC (`\\server\share`). */
  readonly path: string;
  /** What it becomes: `~`, `<workspace>`, `<storage>`. */
  readonly label: string;
}

/** A Windows path: a drive letter or UNC. Windows compares paths without case. */
const WINDOWS = /^(?:[A-Za-z]:[\\/]|\\\\)/;

/** A character that continues a name: the root then only starts a longer name (`/home/al` in `/home/alice`). */
const NAME_CHAR = String.raw`[\p{L}\p{N}_-]`;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, String.raw`\$&`);

/** A path without trailing separators, but `/` and `C:\` stay as they are. */
function trimmed(path: string): string {
  const cut = path.replace(/[\\/]+$/, '');
  return cut === '' || /^[A-Za-z]:$/.test(cut) ? path : cut;
}

/**
 * The spellings of a path that logs use: as it is, with `/` for `\`, with `\\` (JSON), as the path
 * of a `file:` URI (`/c%3A/Users/…`, `/C:/Users/…`) and with `%20` for spaces.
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
      found.add(`/${letter.toLowerCase()}%3A${rest}`);
      found.add(`/${letter}:${rest}`);
    }
  }
  for (const each of [...found]) {
    if (each.includes(' ')) found.add(each.replace(/ /g, '%20'));
  }
  return [...found];
}

/** Too short to replace safely: a file system root, a drive, or no path at all. */
function tooShort(path: string): boolean {
  return path.length < 3 || /^[A-Za-z]:[\\/]?$/.test(path) || /^[\\/]+$/.test(path);
}

/**
 * Replaces each root in `text` by its label, the longest spelling first, so a workspace inside the
 * home folder becomes `<workspace>`, not `~/…`. A root matches only as a whole path segment:
 * `/home/al` does not shorten `/home/alice`. Windows paths match in any case.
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
  if (variants.length === 0) return (text) => text;
  variants.sort((a, b) => b.spelling.length - a.spelling.length);
  const labels = new Map<string, string>();
  const parts = variants.map((variant, index) => {
    labels.set(`p${String(index)}`, variant.label);
    const body = variant.windows
      ? [...variant.spelling]
          .map((char) =>
            /\p{L}/u.test(char) && char.toLowerCase() !== char.toUpperCase()
              ? `[${escape(char.toLowerCase())}${escape(char.toUpperCase())}]`
              : escape(char),
          )
          .join('')
      : escape(variant.spelling);
    return `(?<p${String(index)}>${body})`;
  });
  const pattern = new RegExp(
    `(?<!${NAME_CHAR})(?:${parts.join('|')})(?!${NAME_CHAR}|\\.${NAME_CHAR})`,
    'gu',
  );
  return (text) =>
    text.replace(pattern, (...args: unknown[]) => {
      const groups = args.at(-1) as Record<string, string | undefined>;
      for (const [name, label] of labels) {
        if (groups[name] !== undefined) return label;
      }
      return String(args[0]);
    });
}
