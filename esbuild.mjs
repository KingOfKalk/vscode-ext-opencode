import { build } from 'esbuild';

await build({
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.js',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  // VS Code 1.95.0, the minimum in `engines.vscode`, runs extensions on Node 20.
  target: 'node20',
  external: ['vscode'],
  // Not packaged: `files` in package.json lists only dist/extension.js.
  sourcemap: false,
  minify: false,
  logLevel: 'info',
});
