// The OpenCode version of the lifecycle tests: the newest tested version of opencode-versions.json
// (as Integration; Contract covers the others on Linux), or the one in $OPENCODE_VERSION.
// setup.ts downloads it before the tests start.
import { join } from 'node:path';
import { binaryName, cacheDir, opencodePlatform, readVersions } from '../../scripts/opencode.mjs';

export interface Target {
  version: string;
  binary: string;
}

export function target(): Target {
  const tested = readVersions().tested.map((entry) => entry.version);
  const version = process.env.OPENCODE_VERSION || tested.at(-1);
  if (!version || !tested.includes(version)) {
    throw new Error(
      `OPENCODE_VERSION=${String(version)} is not a tested version (${tested.join(', ')})`,
    );
  }
  const platform = opencodePlatform(process.platform, process.arch);
  return {
    version,
    binary: join(cacheDir(), `opencode-${version}-${platform}`, binaryName(platform)),
  };
}
