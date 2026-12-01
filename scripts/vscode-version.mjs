// Prints the exact VS Code version behind a selector, for the cache key of the smoke job.
// Usage: node scripts/vscode-version.mjs <min|stable|X.Y.Z>
// Exits 1 if the selector is unknown or the update service does not answer.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describeFailure, resolveVersion } from './vscode.mjs';

const entry = process.argv[1];
if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const selector = process.argv[2];
    if (!selector) throw new Error('usage: node scripts/vscode-version.mjs <min|stable|X.Y.Z>');
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    console.log(await resolveVersion(selector, manifest.engines.vscode));
  } catch (error) {
    console.error(describeFailure(error));
    process.exitCode = 1;
  }
}
