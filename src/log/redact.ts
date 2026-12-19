// Redaction before any line reaches a log channel or a Notification (SPEC-PLAT-04, SPEC-INST-13):
// known secrets (the instance passwords), the values of keys named like key, token, secret,
// password, authorization or cookie (and OAuth's `access` and `refresh`), credentials of an auth
// scheme, the user info of a URL, cookie headers, the OAuth `code` of a query, and provider and
// forge tokens by their well-known prefixes.
//
// Every pattern runs in linear time on a long line: a key name has at most 64 characters before its
// secret word, and no quantifier repeats a group that can match the same text in two ways.

export const REDACTED = '[REDACTED]';

/** A key name that ends in one of the secret words: `apiKey`, `x-api-key`, `OPENCODE_PASSWORD`. */
const NAME = String.raw`[A-Za-z0-9_.-]{0,64}?(?:key|token|secret|password|authorization|cookie)`;
/** Also secret as exact key names, e.g. in OpenCode's OAuth records: `{"access": …, "refresh": …}`. */
const EXACT = 'access|refresh';
/** A quoted string, double or single. */
const QUOTED = String.raw`"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'`;
/** A JSON value other than an object or array: a string, number, boolean or null. */
const VALUE = String.raw`(?:${QUOTED}|-?\d[\w.+-]*|true|false|null)`;

const PATTERNS: [RegExp, string][] = [
  // Cookie headers: the whole value up to the end of the line (it holds `;` and spaces).
  [/\b((?:set-)?cookie)([ \t]*:[ \t]*)[^\r\n]+/gi, `$1$2${REDACTED}`],
  // JSON and JS with a quoted key: "apiKey": "value", 'token': 123, "refresh": "value"
  [
    new RegExp(String.raw`(["'])(${NAME}|${EXACT})\1(\s*:\s*)${VALUE}`, 'gi'),
    `$1$2$1$3"${REDACTED}"`,
  ],
  // logfmt, environment and query strings, with or without spaces round `=`: token=value,
  // password = "two words", token='a b c', access=value
  [
    new RegExp(String.raw`\b(${NAME}|${EXACT})([ \t]*=[ \t]*)(?:${QUOTED}|[^\s&,;'"]+)`, 'gi'),
    `$1$2${REDACTED}`,
  ],
  // Headers, YAML and JS with a bare key: Authorization: Basic abc, password: value,
  // apiKey: "value", { password: 'value' }
  [
    new RegExp(
      String.raw`\b(${NAME})([ \t]*:[ \t]*)(?:${QUOTED}|(?:(?:Basic|Bearer)[ \t]+)?[^\s,;"'&]+)`,
      'gi',
    ),
    `$1$2${REDACTED}`,
  ],
  // A command-line flag whose value is the next word: --token abc, --api-key abc, -key abc. The
  // flag name ends in a secret word and white space follows at once, so `--token-file x` and the
  // words "token count 5" are not touched.
  [new RegExp(String.raw`(?<![\w-])(--?${NAME})([ \t]+)\S+`, 'gi'), `$1$2${REDACTED}`],
  // The OAuth authorization code in a query string.
  [/([?&]code=)[^\s&#]+/gi, `$1${REDACTED}`],
  // The user info of a URL, user and password: https://user:password@host, ssh://git@host
  [/\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/?#@]+@/gi, `$1${REDACTED}@`],
  // Credentials of an auth scheme anywhere.
  [/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._~-]{8,}/g, `$1 ${REDACTED}`],
  // Provider and forge keys by prefix, with enough characters after it not to hit ordinary words:
  // OpenAI and Anthropic (sk-, sk-ant-), xAI, GitHub tokens (personal, OAuth, user-to-server,
  // server-to-server, refresh, fine-grained), GitLab personal tokens, Google API keys.
  [/\b(?:sk-|xai-|gh[pousr]_|github_pat_|glpat-)[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, REDACTED],
  // AWS access key IDs (long-term and temporary).
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
];

/** Shorter values are not replaced as plain text: they would hide ordinary words. */
const MIN_SECRET_LENGTH = 8;

export function redact(text: string, secrets: Iterable<string> = []): string {
  let result = text;
  for (const secret of secrets) {
    if (secret.length >= MIN_SECRET_LENGTH) result = result.split(secret).join(REDACTED);
  }
  for (const [pattern, replacement] of PATTERNS) result = result.replace(pattern, replacement);
  return result;
}
