// Vitest global setup of the contract tests: downloads and checks the binaries once, before any
// test file starts an instance.
import { cacheDir, ensureOpencode } from '../../scripts/opencode.mjs';
import { targets } from './versions';

export default async function setup(): Promise<void> {
  for (const { version } of targets()) await ensureOpencode(version, cacheDir());
}
