// SPEC-CHAT-11: the content security policy of a chat editor and its page. A browser test that
// shows the policy blocking an injected inline script is for the Integration job (v0.3.0).
import { describe, expect, it } from 'vitest';
import { chatPage, contentSecurityPolicy, escapeAttribute, newNonce } from '../../src/chat/html';

const SOURCE = 'https://*.vscode-cdn.net';

const page = (nonce = 'bm9uY2U=') =>
  chatPage({
    cspSource: SOURCE,
    nonce,
    scriptUri: 'https://file.vscode-cdn.net/ext/dist/webview/main.js',
    styleUri: 'https://file.vscode-cdn.net/ext/dist/webview/main.css',
    language: 'de',
  });

describe('content security policy (SPEC-CHAT-11)', () => {
  it('is the policy of the spec, to the letter', () => {
    expect(contentSecurityPolicy(SOURCE, 'abc')).toBe(
      "default-src 'none'; script-src 'nonce-abc'; " +
        `style-src ${SOURCE} 'unsafe-inline'; img-src ${SOURCE} data:; ` +
        `font-src ${SOURCE}; connect-src 'none'`,
    );
  });

  it('runs scripts by nonce only: no unsafe-inline or unsafe-eval for scripts, no other source', () => {
    const directives = new Map(
      contentSecurityPolicy(SOURCE, 'abc')
        .split('; ')
        .map((directive) => {
          const [name = '', ...values] = directive.split(' ');
          return [name, values] as const;
        }),
    );
    expect(directives.get('script-src')).toEqual(["'nonce-abc'"]);
    expect(directives.get('default-src')).toEqual(["'none'"]);
    expect(directives.get('connect-src')).toEqual(["'none'"]);
    expect(contentSecurityPolicy(SOURCE, 'abc')).not.toContain('unsafe-eval');
    // NFR-SEC-06 erratum (OS-6): inline styles page-wide, nothing else inline.
    expect(contentSecurityPolicy(SOURCE, 'abc').match(/'unsafe-inline'/g)).toHaveLength(1);
    expect(directives.get('style-src')).toContain("'unsafe-inline'");
  });

  it('makes a new random nonce for every page', () => {
    const nonces = new Set(Array.from({ length: 50 }, () => newNonce()));
    expect(nonces.size).toBe(50);
    for (const nonce of nonces) expect(Buffer.from(nonce, 'base64')).toHaveLength(16);
  });
});

describe('chat editor page (SPEC-CHAT-11)', () => {
  it('has the policy as its first resource and loads the bundle by nonce', () => {
    const html = page();
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)?.[1];
    expect(csp?.replace(/&#39;/g, "'")).toBe(contentSecurityPolicy(SOURCE, 'bm9uY2U='));
    expect(html.indexOf('Content-Security-Policy')).toBeLessThan(html.indexOf('<link'));
    expect(html).toContain(
      '<script type="module" nonce="bm9uY2U=" src="https://file.vscode-cdn.net/ext/dist/webview/main.js"></script>',
    );
    expect(html).toContain('<html lang="de">');
  });

  it('has no inline script, no event handler attribute, no form and no command link', () => {
    const html = page();
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)];
    expect(scripts).toHaveLength(1);
    expect(scripts[0]?.[1]).toBe('');
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).not.toMatch(/<form\b/i);
    expect(html).not.toContain('command:');
  });

  it('escapes what goes into attributes', () => {
    expect(escapeAttribute(`"><script>'&`)).toBe('&quot;&gt;&lt;script&gt;&#39;&amp;');
    const html = chatPage({
      cspSource: SOURCE,
      nonce: 'n',
      scriptUri: 'x" onload="alert(1)',
      styleUri: 's',
      language: 'en"><script>',
    });
    expect(html).not.toContain('onload="');
    expect(html).not.toContain('"><script>');
  });
});
