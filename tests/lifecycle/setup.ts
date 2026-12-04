// Vitest global setup of the lifecycle tests: downloads and checks the binary once.
import { cacheDir, ensureOpencode } from '../../scripts/opencode.mjs';
import { target } from './target';

export default async function setup(): Promise<void> {
  await ensureOpencode(target().version, cacheDir());
}
