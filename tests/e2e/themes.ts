// The themes of the E2E tests: the loud palette, and Dark Modern and Light Modern with the values
// of VS Code's own theme files (themes/*.json, see their `$comment`). Test code only.
import type { ThemeKind } from '../../src/chat/protocol';
import { loudPalette } from './colors';
import darkModern from './themes/dark-modern.json';
import lightModern from './themes/light-modern.json';

export interface Theme {
  /** For test titles and screenshot names. */
  name: string;
  slug: string;
  /** The kind the host sends with `init` (`ColorThemeKind`). */
  kind: ThemeKind;
  /** The class VS Code puts on `body` for the theme kind. */
  bodyClass: string;
  /** Every `--vscode-*` variable VS Code sets on the root element. */
  variables: Record<string, string>;
  /** The colours are those of a real theme: axe's contrast check is meaningful. */
  realContrast: boolean;
}

/** The fonts: VS Code's defaults, system fonts here. Not colours, the same in every theme. */
export const FONTS: Record<string, string> = {
  '--vscode-font-family': 'system-ui, sans-serif',
  '--vscode-font-size': '13px',
  '--vscode-font-weight': 'normal',
  '--vscode-editor-font-family': 'ui-monospace, monospace',
  '--vscode-editor-font-size': '14px',
};

/** The colours of the loud theme: one per colour variable. */
export const PALETTE = loudPalette();

export const LOUD: Theme = {
  name: 'Loud',
  slug: 'loud',
  kind: 'dark',
  bodyClass: 'vscode-dark',
  variables: { ...PALETTE, ...FONTS },
  realContrast: false,
};

export const DARK_MODERN: Theme = {
  name: 'Dark Modern',
  slug: 'dark-modern',
  kind: 'dark',
  bodyClass: 'vscode-dark',
  variables: { ...darkModern.variables, ...FONTS },
  realContrast: true,
};

export const LIGHT_MODERN: Theme = {
  name: 'Light Modern',
  slug: 'light-modern',
  kind: 'light',
  bodyClass: 'vscode-light',
  variables: { ...lightModern.variables, ...FONTS },
  realContrast: true,
};

export const THEMES: Theme[] = [LOUD, DARK_MODERN, LIGHT_MODERN];
