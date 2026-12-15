// The harness page of the E2E tests: the real page of a chat editor (`chatPage()`, with its
// content security policy and a nonce) and the real bundle in `dist/webview`, in Chromium. What
// VS Code does around it is replaced by the least that works: `acquireVsCodeApi`, the theme's
// variables on the root element and its classes on `body`, the scroll bars of VS Code's default
// styles, and the host's messages.
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { Page } from '@playwright/test';
import type { HostMessage } from '../../src/chat/protocol';
import {
  chatPage,
  contentSecurityPolicy,
  newNonce,
  WEBVIEW_SCRIPT,
  WEBVIEW_STYLE,
} from '../../src/chat/html';
import type { Found } from './colors';
import type { Theme } from './themes';

/** The origin of the webview resources: what `webview.cspSource` and `asWebviewUri` give in VS Code. */
export const ORIGIN = 'https://webview.test';
/** The release bundle of the page, as `npm run build` writes it. */
export const DIST = join(__dirname, '..', '..', 'dist', 'webview');
/** The bundle with the fake completion sources (global-setup.ts). */
const DIST_E2E = join(__dirname, '..', '..', 'dist', 'webview-e2e');

/** Which bundle a page loads: the release bundle, or the one with fake completion sources. */
export type Bundle = 'release' | 'completion';

const TYPES: Record<string, string> = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.ttf': 'font/ttf',
};

export interface Violation {
  directive: string;
  blocked: string;
  sample: string;
}

export interface Chat {
  page: Page;
  /** The nonce of this page. */
  nonce: string;
  /** The `Content-Security-Policy` of the page, as `chatPage()` wrote it. */
  csp: string;
  /** Messages the webview posted to the host. */
  posted: () => Promise<unknown[]>;
  /**
   * The keys that reached the window, as VS Code's webview host hears them: it forwards every
   * keydown that bubbles up to the window to the keybindings of VS Code (its `pre/index.html`).
   */
  forwarded: () => Promise<string[]>;
  /** Content security policy violations seen by the page. */
  violations: () => Promise<Violation[]>;
  /** Errors on the console and uncaught errors. */
  errors: string[];
  /** Requests that did not go to the webview origin; each is aborted. */
  foreign: string[];
  /** The host sends a message. */
  send: (message: HostMessage) => Promise<void>;
  /** Every colour the browser computed for the page, see `collectColours`. */
  colours: () => Promise<Found[]>;
}

/**
 * The scroll bars of VS Code's default styles of a webview, as VS Code puts them first into the
 * page's head (`src/vs/workbench/contrib/webview/browser/pre/index.html`, VS Code 1.149.0; the
 * same in 1.95.0): `scrollbar-color` on the root element and a 10px `::-webkit-scrollbar`. Since
 * Chromium 121 a `scrollbar-color` (inherited) makes Chromium ignore `::-webkit-scrollbar` and
 * draw its own scroll bar, 15px wide on Linux and Windows (issue #150). The configs start Chromium
 * without `--hide-scrollbars`, so the scroll bars show as in VS Code.
 */
export const VSCODE_SCROLLBAR_STYLES = `@layer vscode-default {
  html { scrollbar-color: var(--vscode-scrollbarSlider-background) var(--vscode-editor-background); }
  ::-webkit-scrollbar { width: 10px; height: 10px; }
  ::-webkit-scrollbar-corner { background-color: var(--vscode-editor-background); }
  ::-webkit-scrollbar-thumb { background-color: var(--vscode-scrollbarSlider-background); }
  ::-webkit-scrollbar-thumb:hover { background-color: var(--vscode-scrollbarSlider-hoverBackground); }
  ::-webkit-scrollbar-thumb:active { background-color: var(--vscode-scrollbarSlider-activeBackground); }
}`;

/**
 * The colours of the scroll bar's slider, which only VS Code's default styles use: the defaults of
 * VS Code's colour registry (`scrollbarSlider.*`, VS Code 1.149.0), which its default themes keep;
 * in high contrast its contrast border, partly transparent.
 */
function scrollbarColours(theme: Theme): Record<string, string> {
  const border = theme.variables['--vscode-contrastBorder'];
  if ((theme.kind === 'highContrast' || theme.kind === 'highContrastLight') && border) {
    return {
      '--vscode-scrollbarSlider-background': `${border}${theme.kind === 'highContrast' ? '99' : '66'}`,
      '--vscode-scrollbarSlider-hoverBackground': `${border}cc`,
      '--vscode-scrollbarSlider-activeBackground': border,
    };
  }
  return theme.kind === 'light'
    ? {
        '--vscode-scrollbarSlider-background': '#64646466',
        '--vscode-scrollbarSlider-hoverBackground': '#646464b3',
        '--vscode-scrollbarSlider-activeBackground': '#00000099',
      }
    : {
        '--vscode-scrollbarSlider-background': '#79797966',
        '--vscode-scrollbarSlider-hoverBackground': '#646464b3',
        '--vscode-scrollbarSlider-activeBackground': '#bfbfbf66',
      };
}

/** Runs in the page before any script of it: the stand-in for `acquireVsCodeApi`, and the watch. */
function installApi(): void {
  const w = window as unknown as Record<string, unknown>;
  const posted: unknown[] = [];
  const violations: Violation[] = [];
  let saved: unknown;
  w.__ocPosted = posted;
  w.__ocViolations = violations;
  // The stand-in of VS Code's key forwarding: a keydown listener on the window, bubbling, added
  // before the page's scripts run (VS Code 1.149.0: `contentWindow.addEventListener('keydown', …)`).
  const forwarded: string[] = [];
  w.__ocForwarded = forwarded;
  window.addEventListener('keydown', (event) => forwarded.push(event.key));
  w.acquireVsCodeApi = () => ({
    postMessage: (message: unknown) => posted.push(JSON.parse(JSON.stringify(message))),
    getState: () => saved,
    setState: (state: unknown) => {
      saved = state;
    },
  });
  document.addEventListener('securitypolicyviolation', (event) => {
    violations.push({
      directive: event.violatedDirective,
      blocked: event.blockedURI,
      sample: event.sample,
    });
  });
}

/** Opens the chat page in `page` with `theme` applied, and waits until the webview said `ready`. */
export async function openChat(
  page: Page,
  theme: Theme,
  bundle: Bundle = 'release',
): Promise<Chat> {
  const dist = bundle === 'completion' ? DIST_E2E : DIST;
  const nonce = newNonce();
  const html = chatPage({
    cspSource: ORIGIN,
    nonce,
    scriptUri: `${ORIGIN}/${WEBVIEW_SCRIPT}`,
    styleUri: `${ORIGIN}/${WEBVIEW_STYLE}`,
    language: 'en',
  }).replace('<head>', `<head><style id="_defaultStyles">${VSCODE_SCROLLBAR_STYLES}</style>`);
  const errors: string[] = [];
  const foreign: string[] = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`);
  });
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) {
      foreign.push(url.href);
      await route.abort();
      return;
    }
    if (url.pathname === '/') {
      await route.fulfill({ contentType: 'text/html', body: html });
      return;
    }
    // Only the files of dist/webview and its chunks (Mermaid, issue 390), by name: no path leaves it.
    const name = url.pathname.slice(1);
    if (!/^(chunks\/)?[\w.-]+$/.test(name) || !(extname(name) in TYPES)) {
      await route.fulfill({ status: 404 });
      return;
    }
    try {
      await route.fulfill({
        contentType: TYPES[extname(name)],
        body: await readFile(join(dist, name)),
      });
    } catch {
      await route.fulfill({ status: 404 });
    }
  });
  await page.addInitScript(installApi);
  await page.goto(`${ORIGIN}/`);
  // What VS Code sets: the theme's variables on the root element, its kind as classes on `body`.
  await page.evaluate(
    ({ variables, bodyClasses }) => {
      for (const [name, value] of Object.entries(variables)) {
        document.documentElement.style.setProperty(name, value);
      }
      document.body.classList.add(...bodyClasses);
    },
    {
      variables: { ...theme.variables, ...scrollbarColours(theme) },
      bodyClasses: theme.bodyClasses,
    },
  );
  await page.waitForFunction(() =>
    (window as unknown as { __ocPosted: { type?: string }[] }).__ocPosted.some(
      (message) => message.type === 'ready',
    ),
  );
  return {
    page,
    nonce,
    csp: contentSecurityPolicy(ORIGIN, nonce),
    errors,
    foreign,
    posted: () => page.evaluate(() => (window as unknown as { __ocPosted: unknown[] }).__ocPosted),
    violations: () =>
      page.evaluate(() => (window as unknown as { __ocViolations: Violation[] }).__ocViolations),
    send: (message) =>
      page.evaluate(
        (data) => {
          window.dispatchEvent(new MessageEvent('message', { data }));
        },
        message.type === 'init' ? { ...message, theme: theme.kind } : message,
      ),
    colours: () => collectColours(page),
    forwarded: () =>
      page.evaluate(() => (window as unknown as { __ocForwarded: string[] }).__ocForwarded),
  };
}

/**
 * Every colour the browser computed for every element of the page and its `::before`, `::after`,
 * `::placeholder` and `::marker`: the colour, the background, the colours of borders and outlines
 * that are drawn, of the text decoration, shadows, gradients and filters (`drop-shadow()`). What the style sheets set and
 * what the browser's own style sheet adds both show here.
 */
async function collectColours(page: Page): Promise<Found[]> {
  return page.evaluate(() => {
    const rows: { element: string; property: string; value: string; native?: true }[] = [];
    const seen = new Set<string>();
    const add = (element: string, property: string, value: string, native?: true) => {
      const id = `${element}\n${property}\n${value}\n${String(native)}`;
      if (seen.has(id)) return;
      seen.add(id);
      rows.push(native ? { element, property, value, native } : { element, property, value });
    };
    // Form controls the browser draws itself, with the colours of its own accent.
    const CONTROLS =
      'input[type="checkbox"], input[type="radio"], input[type="range"], progress, meter';
    const SIDES = ['top', 'right', 'bottom', 'left'];
    for (const el of [document.body, ...document.body.querySelectorAll('*')]) {
      const tag = el.tagName.toLowerCase();
      const id = el.getAttribute('data-oc-id');
      for (const pseudo of ['', '::before', '::after', '::placeholder', '::marker']) {
        const style = getComputedStyle(el, pseudo || null);
        // A pseudo-element is drawn when it has content, or for the ones of its own kind.
        if (pseudo === '::before' || pseudo === '::after') {
          if (style.content === 'none' || style.content === 'normal') continue;
        } else if (pseudo === '::placeholder') {
          if (!el.matches('input, textarea')) continue;
        } else if (pseudo === '::marker') {
          if (style.display !== 'list-item') continue;
        }
        const name = `${id ?? tag}${pseudo}`;
        add(name, 'color', style.color);
        add(name, 'background-color', style.backgroundColor);
        add(name, '-webkit-text-fill-color', style.webkitTextFillColor);
        for (const side of SIDES) {
          const width = parseFloat(style.getPropertyValue(`border-${side}-width`));
          if (style.getPropertyValue(`border-${side}-style`) !== 'none' && width > 0) {
            add(name, `border-${side}-color`, style.getPropertyValue(`border-${side}-color`));
          }
        }
        if (style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0) {
          add(name, 'outline-color', style.outlineColor);
        }
        if (style.textDecorationLine !== 'none') {
          add(name, 'text-decoration-color', style.textDecorationColor);
        }
        if (el.matches('input, textarea')) add(name, 'caret-color', style.caretColor);
        const native = pseudo === '' && el.matches(CONTROLS) && style.appearance !== 'none';
        add(name, 'accent-color', style.accentColor, native ? true : undefined);
        if (el instanceof SVGElement) {
          add(name, 'fill', style.fill);
          add(name, 'stroke', style.stroke);
        }
        add(name, 'box-shadow', style.boxShadow);
        add(name, 'text-shadow', style.textShadow);
        add(name, 'background-image', style.backgroundImage);
        add(name, 'filter', style.filter);
        add(name, 'backdrop-filter', style.getPropertyValue('backdrop-filter'));
      }
    }
    return rows;
  });
}
