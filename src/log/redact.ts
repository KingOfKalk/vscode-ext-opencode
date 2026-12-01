// Redaction before any line reaches a log channel or a Notification (SPEC-PLAT-04, SPEC-INST-13):
// known secrets (the instance passwords), the values of keys named like key, token, secret,
// password or authorization (and OAuth's `access` and `refresh`), credentials of an auth scheme,
// and provider keys by their well-known prefixes.

export const REDACTED = '[REDACTED]';

/** A key name that ends in one of the secret words: `apiKey`, `x-api-key`, `OPENCODE_PASSWORD`. */
const NAME = String.raw`[A-Za-z0-9_.-]*(?:key|token|secret|password|authorization)`;
/** Also secret as exact key names, e.g. in OpenCode's OAuth records: `{"access": …, "refresh": …}`. */
const EXACT = 'access|refresh';
/** A JSON value other than an object or array: a string, number, boolean or null. */
const VALUE = String.raw`(?:"(?:[^"\\]|\\.)*"|-?\d[\w.+-]*|true|false|null)`;

const PATTERNS: [RegExp, string][] = [
  // JSON and JS: "apiKey": "value", "token": 123, "refresh": "value"
  [
    new RegExp(String.raw`(["'])(${NAME}|${EXACT})\1(\s*:\s*)${VALUE}`, 'gi'),
    `$1$2$1$3"${REDACTED}"`,
  ],
  // logfmt, environment and query strings: token=value, token="value", access=value
  [
    new RegExp(String.raw`\b(${NAME}|${EXACT})=(?:"(?:[^"\\]|\\.)*"|[^\s&,;]+)`, 'gi'),
    `$1=${REDACTED}`,
  ],
  // Headers and YAML: Authorization: Basic abc, password: value
  [
    new RegExp(String.raw`\b(${NAME})(\s*:\s*)(?:(?:Basic|Bearer)\s+)?[^\s,;"'&]+`, 'gi'),
    `$1$2${REDACTED}`,
  ],
  // Credentials of an auth scheme anywhere.
  [/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._~-]{8,}/g, `$1 ${REDACTED}`],
  // Provider keys by prefix, with enough characters after it not to hit ordinary words:
  // OpenAI and Anthropic (sk-, sk-ant-), xAI, GitHub tokens, Google API keys.
  [/\b(?:sk-|xai-|ghp_|gho_|github_pat_)[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, REDACTED],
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
