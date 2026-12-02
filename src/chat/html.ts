// The page of a chat editor (SPEC-CHAT-11): a content security policy with a nonce per panel, the
// webview bundle by nonce, no inline script, no form, no command link. No VS Code API here: the
// controller passes the resource URIs, the unit tests check the result.
import { randomBytes } from 'node:crypto';

/** The bundle in `dist/webview`, the only local resource root of a chat editor. */
export const WEBVIEW_DIR = ['dist', 'webview'] as const;
export const WEBVIEW_SCRIPT = 'main.js';
export const WEBVIEW_STYLE = 'main.css';

/** A fresh nonce: 128 random bits, base64. A new one for every page. */
export function newNonce(): string {
  return randomBytes(16).toString('base64');
}

/**
 * SPEC-CHAT-11 to the letter. `style-src 'unsafe-inline'` page-wide is the accepted deviation from
 * NFR-SEC-06 (OS-6, errata in traceability.md): Mermaid (a later sub-issue) injects inline styles.
 * Scripts run by nonce only, never `'unsafe-inline'` or `'unsafe-eval'`.
 */
export function contentSecurityPolicy(cspSource: string, nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src ${cspSource} 'unsafe-inline'`,
    `img-src ${cspSource} data:`,
    `font-src ${cspSource}`,
    "connect-src 'none'",
  ].join('; ');
}

/** For attribute values: the URIs and the language come from VS Code, but nothing is trusted. */
export function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export interface PageOptions {
  /** `webview.cspSource`. */
  cspSource: string;
  nonce: string;
  /** `asWebviewUri` of the script and the style sheet. */
  scriptUri: string;
  styleUri: string;
  /** VS Code's display language (`env.language`). */
  language: string;
}

/** The page: the app renders into `#root`; the text comes later, with `init`. */
export function chatPage(options: PageOptions): string {
  const nonce = escapeAttribute(options.nonce);
  const csp = escapeAttribute(contentSecurityPolicy(options.cspSource, options.nonce));
  return [
    '<!DOCTYPE html>',
    `<html lang="${escapeAttribute(options.language)}">`,
    '<head>',
    '<meta charset="UTF-8">',
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
    `<link rel="stylesheet" href="${escapeAttribute(options.styleUri)}">`,
    '</head>',
    '<body>',
    '<div id="root"></div>',
    `<script type="module" nonce="${nonce}" src="${escapeAttribute(options.scriptUri)}"></script>`,
    '</body>',
    '</html>',
  ].join('\n');
}
