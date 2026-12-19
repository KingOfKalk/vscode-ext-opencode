// Prints the exact VS Code version behind a selector, for the cache key of the smoke job.
// Usage: node scripts/vscode-version.mjs <min|stable|X.Y.Z> [<platform>-<arch>...]
// With platforms (`process.platform`-`process.arch`, e.g. linux-x64 win32-x64 darwin-arm64): the
// version all of them have, for `stable` the lowest of their latest stable releases (#455).
// Exits 1 if the selector or a platform is unknown or the update service does not answer.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describeFailure, resolveCommonVersion, resolveVersion } from './vscode.mjs';

/**
 * Reads `<platform>-<arch>`, e.g. `win32-x64`.
 * @param {string} text
 * @returns {{ platform: string, arch: string }}
 */
export function parseTarget(text) {
  const match = /^([a-z0-9]+)-([a-z0-9]+)$/.exec(text);
  if (!match?.[1] || !match[2]) {
    throw new Error(`${JSON.stringify(text)} is no <platform>-<arch>, e.g. linux-x64`);
  }
  return { platform: match[1], arch: match[2] };
}

const entry = process.argv[1];
if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const [selector, ...platforms] = process.argv.slice(2);
    if (!selector) {
      throw new Error(
        'usage: node scripts/vscode-version.mjs <min|stable|X.Y.Z> [<platform>-<arch>...]',
      );
    }
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const range = manifest.engines.vscode;
    if (platforms.length === 0) {
      console.log(await resolveVersion(selector, range));
    } else {
      const { version, latest } = await resolveCommonVersion(
        selector,
        range,
        platforms.map(parseTarget),
      );
      if (new Set(Object.values(latest)).size > 1) {
        const each = Object.entries(latest).map(([name, value]) => `${name} ${value}`);
        console.error(`The latest stable release differs: ${each.join(', ')}; using ${version}.`);
      }
      console.log(version);
    }
  } catch (error) {
    console.error(describeFailure(error));
    process.exitCode = 1;
  }
}
