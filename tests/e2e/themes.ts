// The themes of the E2E tests: the loud palette, and Dark Modern, Light Modern, Dark High Contrast
// and Light High Contrast with the values of VS Code's own theme files and colour registry
// (themes/*.json, see their `$comment`). Test code only.
import type { ThemeKind } from '../../src/chat/protocol';
import { loudPalette } from './colors';
import darkModern from './themes/dark-modern.json';
import hcDark from './themes/hc-dark.json';
import hcLight from './themes/hc-light.json';
import lightModern from './themes/light-modern.json';

export interface Theme {
  /** For test titles and screenshot names. */
  name: string;
  slug: string;
  /** The kind the host sends with `init` (`ColorThemeKind`). */
  kind: ThemeKind;
  /**
   * The classes VS Code puts on `body` for the theme kind: Light High Contrast has
   * `vscode-high-contrast` as well.
   */
  bodyClasses: string[];
  /** Every `--vscode-*` variable VS Code sets on the root element; the others it leaves unset. */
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
  bodyClasses: ['vscode-dark'],
  variables: { ...PALETTE, ...FONTS },
  realContrast: false,
};

export const DARK_MODERN: Theme = {
  name: 'Dark Modern',
  slug: 'dark-modern',
  kind: 'dark',
  bodyClasses: ['vscode-dark'],
  variables: { ...darkModern.variables, ...FONTS },
  realContrast: true,
};

export const LIGHT_MODERN: Theme = {
  name: 'Light Modern',
  slug: 'light-modern',
  kind: 'light',
  bodyClasses: ['vscode-light'],
  variables: { ...lightModern.variables, ...FONTS },
  realContrast: true,
};

export const HC_DARK: Theme = {
  name: 'Dark High Contrast',
  slug: 'hc-dark',
  kind: 'highContrast',
  bodyClasses: ['vscode-high-contrast'],
  variables: { ...hcDark.variables, ...FONTS },
  realContrast: true,
};

export const HC_LIGHT: Theme = {
  name: 'Light High Contrast',
  slug: 'hc-light',
  kind: 'highContrastLight',
  bodyClasses: ['vscode-high-contrast-light', 'vscode-high-contrast'],
  variables: { ...hcLight.variables, ...FONTS },
  realContrast: true,
};

export const THEMES: Theme[] = [LOUD, DARK_MODERN, LIGHT_MODERN, HC_DARK, HC_LIGHT];

/**
 * The loud palette with the classes of light and high contrast themes all at once: the rules for
 * those kinds use variables only (chat.spec.ts). Not one of THEMES.
 */
export const LOUD_OTHER_KINDS: Theme = {
  ...LOUD,
  name: 'Loud, light and high contrast classes',
  slug: 'loud-other-kinds',
  kind: 'highContrastLight',
  bodyClasses: ['vscode-light', 'vscode-high-contrast', 'vscode-high-contrast-light'],
};
