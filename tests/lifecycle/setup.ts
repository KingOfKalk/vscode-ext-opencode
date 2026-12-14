// Vitest global setup of the lifecycle tests: checks the tarball (downloads it if it is missing)
// and unpacks the binary of this run into a run directory of its own, read-only for the run (#404).
import type { TestProject } from 'vitest/node';
import {
  cacheDir,
  createRunDir,
  ensureOpencode,
  removeRunDir,
  sealRunDir,
} from '../../scripts/opencode.mjs';
import { targetVersion } from './target';

export default async function setup(project: TestProject): Promise<() => void> {
  const run = await createRunDir(cacheDir());
  const remove = () => removeRunDir(run);
  try {
    await ensureOpencode(targetVersion(), cacheDir(), { runDir: run });
    sealRunDir(run);
  } catch (error) {
    remove();
    throw error;
  }
  project.provide('run', run);
  return remove;
}
