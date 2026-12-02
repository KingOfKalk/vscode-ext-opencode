// The license notices of the webview bundle (esbuild.mjs): every bundled package, a nested one as
// itself.
import { describe, expect, it } from 'vitest';
import { bundledPackages } from '../../scripts/bundled-packages.mjs';

describe('bundledPackages', () => {
  it('names every package of the inputs once, a nested package as itself in its own directory', () => {
    expect(
      bundledPackages([
        'src/webview/app.tsx',
        'node_modules/markdown-it/dist/index.cjs.js',
        'node_modules/markdown-it/lib/x.mjs',
        'node_modules/markdown-it/node_modules/entities/dist/esm/decode.js',
        'node_modules/entities/lib/index.js',
        'node_modules/@mdit/plugin-tasklist/dist/index.js',
        'node_modules/@scope/a/node_modules/@other/b/index.js',
      ]),
    ).toEqual([
      { name: '@mdit/plugin-tasklist', dir: 'node_modules/@mdit/plugin-tasklist' },
      { name: '@other/b', dir: 'node_modules/@scope/a/node_modules/@other/b' },
      { name: 'entities', dir: 'node_modules/entities' },
      { name: 'entities', dir: 'node_modules/markdown-it/node_modules/entities' },
      { name: 'markdown-it', dir: 'node_modules/markdown-it' },
    ]);
  });
});
