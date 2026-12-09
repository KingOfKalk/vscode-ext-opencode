// The name-based "sensitive" badge of a context chip (SPEC-CHAT-09, FR-CTX-07, issue 196): a file
// or folder whose NAME says it may hold secrets (`.env`, `*.pem`, `id_ed25519`, anything in `.ssh/`).
// It does not depend on Git, so a workspace without a repository gets the warning the "ignored"
// badge cannot give. It is a hint, never a block: the chip is sent as the user added it. The list
// is fixed (no setting) and is the one the spec quotes. Pure: no DOM and no VS Code API.

/**
 * What marks a name as sensitive; matched case-insensitively, against the last segment of a path
 * (a file or a folder), after the dots and spaces Windows drops at its end.
 */
export const SENSITIVE_NAMES = {
  /** The whole name: `.env`, `credentials`, ... */
  exact: [
    '.env',
    '.npmrc',
    '.pypirc',
    '.netrc',
    '_netrc',
    '.git-credentials',
    '.htpasswd',
    '.pgpass',
    'credentials',
    'credentials.json',
  ],
  /** The name ends with one of these: `server.pem`, ... */
  extensions: ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.kdbx'],
  /** The name starts with one of these and has more (`.env.local`, `id_rsa`, `secrets.json`). */
  prefixes: ['.env.', 'id_', 'secrets.'],
  /** A name of a prefix that ends with one of these is a template or a public key, not a secret. */
  harmless: ['.example', '.sample', '.template', '.dist', '.pub'],
} as const;

/** A folder with one of these names is sensitive, and so is everything in it. */
export const SENSITIVE_FOLDERS = ['.ssh', '.aws', '.gnupg'] as const;

/** A file that is sensitive by its folder and name: the folder segment, then the file. */
export const SENSITIVE_FILES = [
  ['.kube', 'config'],
  ['.docker', 'config.json'],
] as const;

/** A segment as Windows reads it (no trailing dots or spaces), in lower case. */
const normalised = (segment: string) => segment.replace(/[. ]+$/, '').toLowerCase();

/** Whether `name` (one segment, normalised) is a sensitive file or folder name. */
function sensitiveName(name: string): boolean {
  if (name === '') return false;
  const { exact, extensions, prefixes, harmless } = SENSITIVE_NAMES;
  if ((exact as readonly string[]).includes(name)) return true;
  if (extensions.some((extension) => name.endsWith(extension))) return true;
  // A name of a prefix that is longer than the prefix (`secrets.`, `.env.`, `id_`: more must follow).
  if (!prefixes.some((prefix) => name.startsWith(prefix) && name.length > prefix.length)) {
    return false;
  }
  return !harmless.some((ending) => name.endsWith(ending));
}

/**
 * Whether the file or folder at `path` may hold secrets, by its name alone (issue 196): the name
 * list of `SENSITIVE_NAMES`, anything in a `SENSITIVE_FOLDERS` folder (and the folder itself), and
 * the `SENSITIVE_FILES`. `/` and `\` separate segments; case does not matter. Pass the path
 * relative to its workspace folder, so a workspace that lives in a folder with such a name is not
 * all sensitive. An empty path is not.
 */
export function isSensitivePath(path: string): boolean {
  const segments = path
    .split(/[\\/]/)
    .map(normalised)
    .filter((segment) => segment !== '');
  const last = segments[segments.length - 1];
  if (last === undefined) return false;
  if (segments.some((segment) => (SENSITIVE_FOLDERS as readonly string[]).includes(segment))) {
    return true;
  }
  const parent = segments[segments.length - 2];
  if (SENSITIVE_FILES.some(([folder, file]) => parent === folder && last === file)) return true;
  return sensitiveName(last);
}
