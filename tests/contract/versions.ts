// The OpenCode versions under test: every tested version of opencode-versions.json, or only the
// one in $OPENCODE_VERSION. setup.ts unpacks them into the run directory before the tests start.
import { join } from 'node:path';
import { inject } from 'vitest';
import { binaryName, opencodePlatform, readVersions } from '../../scripts/opencode.mjs';

export interface Target {
  version: string;
  binary: string;
}

/** The targets of the run directory `run` (default: the one setup.ts provides). */
export function targets(run: string = inject('run')): Target[] {
  const tested = readVersions().tested.map((entry) => entry.version);
  const only = process.env.OPENCODE_VERSION;
  if (only && !tested.includes(only)) {
    throw new Error(`OPENCODE_VERSION=${only} is not a tested version (${tested.join(', ')})`);
  }
  const platform = opencodePlatform(process.platform, process.arch);
  return (only ? [only] : tested).map((version) => ({
    version,
    binary: join(run, `opencode-${version}-${platform}`, binaryName(platform)),
  }));
}

export const TARGETS = targets();
