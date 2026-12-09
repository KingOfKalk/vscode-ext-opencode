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
  /** `.env.local`, `.env.production`: the name starts with this and has more. */
  envPrefix: '.env.',
  /** `.env.example` and the like are templates, not secrets. */
  envHarmless: ['.example', '.sample', '.template', '.dist'],
  /**
   * SSH private keys (`id_rsa`, `id_ed25519_sk`, `id_github`): the name starts with this, has more
   * and no `.` at all. `id_rsa.pub` (a public key) and source files (`id_utils.ts`) have one.
   */
  keyPrefix: 'id_',
  /**
   * `secrets.json`, `secrets.yaml`: the name starts with this and ends with a data or config
   * extension. Not code (`secrets.ts`, `secrets.test.ts`, `secrets.py`).
   */
  secretsPrefix: 'secrets.',
  secretsExtensions: [
    '.json',
    '.yaml',
    '.yml',
    '.toml',
    '.ini',
    '.env',
    '.txt',
    '.properties',
    '.xml',
    '.conf',
    '.cfg',
  ],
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
  const { exact, extensions, envPrefix, envHarmless, keyPrefix, secretsPrefix, secretsExtensions } =
    SENSITIVE_NAMES;
  if ((exact as readonly string[]).includes(name)) return true;
  if (extensions.some((extension) => name.endsWith(extension))) return true;
  // More must follow each prefix: `.env.`, `id_` and `secrets.` alone are no secrets.
  if (name.startsWith(envPrefix) && name.length > envPrefix.length) {
    return !envHarmless.some((ending) => name.endsWith(ending));
  }
  if (name.startsWith(keyPrefix) && name.length > keyPrefix.length) return !name.includes('.');
  return (
    name.startsWith(secretsPrefix) &&
    name.length > secretsPrefix.length &&
    secretsExtensions.some((extension) => name.endsWith(extension))
  );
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
