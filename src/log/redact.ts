// Redaction before any line reaches a log channel (SPEC-PLAT-04, SPEC-INST-13): known secrets
// (the instance password) and the values of keys named like key, token, secret, password or
// authorization.

export const REDACTED = '[REDACTED]';

/** A key name that ends in one of the secret words: `apiKey`, `x-api-key`, `OPENCODE_PASSWORD`. */
const NAME = String.raw`[A-Za-z0-9_.-]*(?:key|token|secret|password|authorization)`;

const PATTERNS: [RegExp, string][] = [
  // JSON and JS: "apiKey": "value"
  [
    new RegExp(String.raw`(["'])(${NAME})\1(\s*:\s*)"(?:[^"\\]|\\.)*"`, 'gi'),
    `$1$2$1$3"${REDACTED}"`,
  ],
  // logfmt, environment and query strings: token=value, token="value"
  [new RegExp(String.raw`\b(${NAME})=(?:"(?:[^"\\]|\\.)*"|[^\s&,;]+)`, 'gi'), `$1=${REDACTED}`],
  // Headers and YAML: Authorization: Basic abc, password: value
  [
    new RegExp(String.raw`\b(${NAME})(\s*:\s*)(?:(?:Basic|Bearer)\s+)?[^\s,;"'&]+`, 'gi'),
    `$1$2${REDACTED}`,
  ],
  // Credentials of an auth scheme anywhere.
  [/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._~-]{8,}/g, `$1 ${REDACTED}`],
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
