// Vitest global setup of the lifecycle tests: checks the tarball (downloads it if it is missing)
// and unpacks the binary of this run into a run directory of its own (#404).
import { rm } from 'node:fs/promises';
import type { TestProject } from 'vitest/node';
import { cacheDir, createRunDir, ensureOpencode } from '../../scripts/opencode.mjs';
import { targetVersion } from './target';

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const run = await createRunDir(cacheDir());
  const remove = () => rm(run, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  try {
    await ensureOpencode(targetVersion(), cacheDir(), { runDir: run });
  } catch (error) {
    await remove();
    throw error;
  }
  project.provide('run', run);
  return remove;
}
