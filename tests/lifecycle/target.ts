// The OpenCode version of the lifecycle tests: the newest tested version of opencode-versions.json
// (as Integration; Contract covers the others on Linux), or the one in $OPENCODE_VERSION.
// setup.ts unpacks it into the run directory before the tests start.
import { join } from 'node:path';
import { inject } from 'vitest';
import { binaryName, opencodePlatform, readVersions } from '../../scripts/opencode.mjs';

export interface Target {
  version: string;
  binary: string;
}

/** The version under test (setup.ts runs it outside the test files, without `inject`). */
export function targetVersion(): string {
  const tested = readVersions().tested.map((entry) => entry.version);
  const version = process.env.OPENCODE_VERSION || tested.at(-1);
  if (!version || !tested.includes(version)) {
    throw new Error(
      `OPENCODE_VERSION=${String(version)} is not a tested version (${tested.join(', ')})`,
    );
  }
  return version;
}

export function target(): Target {
  const version = targetVersion();
  const platform = opencodePlatform(process.platform, process.arch);
  return {
    version,
    binary: join(inject('run'), `opencode-${version}-${platform}`, binaryName(platform)),
  };
}
