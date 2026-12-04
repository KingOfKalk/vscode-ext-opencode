// "OpenCode Dev: Toggle Loud Palette" (SPEC-DIST-06): the loud test palette of the E2E tests
// (src/dev/palette.ts) on the page: every colour variable the style sheets use gets its own
// colour, so a colour that comes from no variable stands out. Dev build only.
import { loudPalette } from '../../dev/palette';

/** In the dev bundle only: scripts/check-vsix.mjs looks for it in a release. */
export const PALETTE_MARKER = 'oc-dev-loud-palette';

/**
 * The palette of one page: `toggle()` sets it and returns true, or takes it off again and returns
 * false. What the page had is put back, except a variable VS Code set anew meanwhile (a theme
 * change): that keeps its new value.
 */
export function createLoudPalette(
  doc: Document,
  variables: readonly string[],
): { toggle(): boolean } {
  /** The loud colour each variable got, and the value it had. */
  let saved: Map<string, { loud: string; before: string }> | undefined;
  const root = doc.documentElement;
  return {
    toggle() {
      if (saved) {
        for (const [name, { loud, before }] of saved) {
          if (root.style.getPropertyValue(name) !== loud) continue;
          if (before === '') root.style.removeProperty(name);
          else root.style.setProperty(name, before);
        }
        saved = undefined;
        root.removeAttribute(PALETTE_MARKER);
        return false;
      }
      saved = new Map();
      for (const [name, loud] of Object.entries(loudPalette(variables))) {
        saved.set(name, { loud, before: root.style.getPropertyValue(name) });
        root.style.setProperty(name, loud);
      }
      root.setAttribute(PALETTE_MARKER, '');
      return true;
    },
  };
}
