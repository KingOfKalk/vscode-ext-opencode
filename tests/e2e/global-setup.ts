// Before the E2E tests and `npm run docs:ui`: builds the second bundle of the chat page, the real
// app with the fake completion sources of tests/webview/fixtures (#164), into dist/webview-e2e,
// with the options of the release bundle. The fixtures with `bundle: 'completion'` open it; every
// other fixture opens the release bundle of `npm run build` (dist/webview).
//
// The build runs in a Node process of its own: an ES module imported here goes through
// Playwright's loader, after which the specs can no longer import the `.mjs` files of src/dev.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');

/** Where the bundle with the fake sources goes. */
export const E2E_BUNDLE = join(ROOT, 'dist', 'webview-e2e');

/** The build, as an ES module: the entry and the output directory are its arguments. */
const BUILD = `
import { build } from 'esbuild';
import { webviewOptions } from './scripts/build-options.mjs';
const [entry, outdir] = process.argv.slice(1);
await build({
  ...webviewOptions(false),
  entryPoints: { main: entry },
  outdir,
  metafile: false,
  logLevel: 'warning',
});
`;

export default function globalSetup(): void {
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      BUILD,
      join(ROOT, 'tests', 'webview', 'fixtures', 'completion-entry.ts'),
      E2E_BUNDLE,
    ],
    { cwd: ROOT, stdio: 'inherit' },
  );
}
