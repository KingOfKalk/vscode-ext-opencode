// The loud test palette (SPEC-CHAT-17, SPEC-DIST-05, SPEC-DIST-06): shared by the E2E tests
// (tests/e2e/colors.ts) and the dev build's "Toggle Loud Palette" (src/webview/dev). Pure
// functions, no DOM, no VS Code API.
import { colourVariablesIn } from './colourVariables.mjs';

export { colourVariablesIn };

/** An HSL colour with full saturation as `#rrggbb`. */
export function hsl(hue: number, lightness: number): string {
  const l = lightness / 100;
  const a = Math.min(l, 1 - l);
  const channel = (n: number) => {
    const k = (n + hue / 30) % 12;
    const value = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(value * 255)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}

/**
 * The loud palette: every colour variable gets its own colour, fully saturated and far from the
 * ones next to it (the golden angle around the hue circle, three lightness steps). A colour that
 * does not come from a variable then stands out, in a screenshot and in the colour check, and the
 * colour of an element names the variable it takes.
 */
export function loudPalette(variables: readonly string[]): Record<string, string> {
  // Two colours for one variable would make the palette lie about it. The text is also a marker of
  // the dev build (src/dev/manifest.json): scripts/check-vsix.mjs looks for it in a release.
  if (new Set(variables).size !== variables.length) {
    throw new Error('oc-dev-palette: a colour variable is listed twice');
  }
  const lightness = [50, 62, 38];
  return Object.fromEntries(
    variables.map((name, index) => [
      name,
      hsl((index * 137.508) % 360, lightness[index % lightness.length] ?? 50),
    ]),
  );
}
