// SPEC-DIST-06: the esbuild `define` removes the dev code from every bundle but the dev build's, by
// dead-code elimination. The bundles are built in memory with the options of esbuild.mjs.
import { build, type BuildOptions } from 'esbuild';
import { describe, expect, it } from 'vitest';
import {
  defines,
  hostOptions,
  styleVariables,
  webviewOptions,
} from '../../scripts/build-options.mjs';
import { CHUNK, DEV_COMMAND_PREFIX, DEV_MARKERS } from '../../scripts/check-vsix.mjs';
import { colourVariables, loudPalette } from '../e2e/colors';
import { loudPalette as sharedPalette } from '../../src/dev/palette';

/** The text of every file a build makes, by name. */
async function bundles(options: BuildOptions): Promise<Map<string, string>> {
  const result = await build({ ...options, write: false, logLevel: 'silent' });
  return new Map(result.outputFiles.map((file) => [file.path, file.text]));
}

const NEEDLES = [DEV_COMMAND_PREFIX, ...DEV_MARKERS.host, ...DEV_MARKERS.webview];

describe('the dev build (SPEC-DIST-06)', () => {
  it('defines __DEV__ as false for a release and true for the dev build', () => {
    expect(defines(false).__DEV__).toBe('false');
    expect(defines(true).__DEV__).toBe('true');
    expect(defines(false).__COLOUR_VARIABLES__).toBe('[]');
    expect(JSON.parse(defines(true).__COLOUR_VARIABLES__ ?? '') as unknown).toEqual(
      styleVariables(),
    );
  });

  it('reads the colour variables the E2E tests use for the loud palette', () => {
    expect(styleVariables()).toEqual(colourVariables());
    expect(sharedPalette(styleVariables())).toEqual(loudPalette());
  });

  describe('release bundles', () => {
    it('have no dev command, marker or palette string: the host bundle', async () => {
      const files = await bundles(hostOptions(false));
      expect(files.size).toBe(1);
      for (const [name, text] of files) {
        for (const needle of NEEDLES) expect(text, `${name}: ${needle}`).not.toContain(needle);
        expect(text).not.toContain('registerDevCommands');
        expect(text).not.toContain('ProtocolLog');
        expect(text).not.toContain('dumpStore');
      }
    });

    it('have no dev command, marker or palette string: the webview bundle, its chunks and its style sheet', async () => {
      const files = await bundles(webviewOptions(false));
      const names = [...files.keys()].map((name) => name.replace(/^.*\/webview\//, ''));
      expect(names.filter((name) => !name.startsWith('chunks/')).sort()).toEqual([
        'codicon.ttf',
        'main.css',
        'main.js',
      ]);
      // Mermaid and its diagram types (issue 390): chunks of the pattern check-vsix takes.
      const chunks = names.filter((name) => name.startsWith('chunks/'));
      expect(chunks.length).toBeGreaterThan(1);
      for (const name of chunks) expect(CHUNK.test(`extension/dist/webview/${name}`)).toBe(true);
      for (const [name, text] of files) {
        if (name.endsWith('.ttf')) continue;
        for (const needle of NEEDLES) expect(text, `${name}: ${needle}`).not.toContain(needle);
        // The loud palette's own code: the golden angle.
        expect(text, name).not.toContain('137.508');
      }
    });
  });

  describe('dev bundles', () => {
    it('have the commands and every marker of the host', async () => {
      const [text = ''] = (await bundles(hostOptions(true))).values();
      for (const marker of DEV_MARKERS.host) expect(text).toContain(marker);
      expect(text).toContain(DEV_COMMAND_PREFIX);
      expect(text).toContain('registerDevCommands');
    });

    it('have every marker of the webview and the palette', async () => {
      const files = await bundles(webviewOptions(true));
      const script = [...files].find(([name]) => name.endsWith('main.js'))?.[1] ?? '';
      for (const marker of DEV_MARKERS.webview) expect(script).toContain(marker);
      expect(script).toContain('137.508');
      // The variables of the style sheets are in it, for the palette: in main.js or a chunk it
      // imports (esbuild may move a constant both share into one, issue 390).
      const scripts = [...files]
        .filter(([name]) => name.endsWith('.js'))
        .map(([, text]) => text)
        .join('\n');
      expect(scripts).toContain('--vscode-editor-background');
      expect(scripts).toContain('--vscode-charts-blue');
      // No dev style sheet: the labels are styled from the script.
      const css = [...files].find(([name]) => name.endsWith('main.css'))?.[1] ?? '';
      for (const needle of NEEDLES) expect(css).not.toContain(needle);
    });
  });
});
