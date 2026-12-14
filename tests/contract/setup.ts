// Vitest global setup of the contract tests: checks the tarballs (downloads what is missing) and
// unpacks the binaries of this run, OpenCode's and ripgrep's, into a run directory of its own
// before any test file starts an instance (#404). The tests find it with `inject('run')`.
import { spawnSync } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';
import { cacheDir, createRunDir, ensureOpencode, readVersions } from '../../scripts/opencode.mjs';
import { ensureRipgrep, RIPGREP } from '../../scripts/ripgrep.mjs';

declare module 'vitest' {
  export interface ProvidedContext {
    /** The run directory of `createRunDir`: the binaries of this run. */
    run: string;
    /** The directory with the `rg` of this run, first on OpenCode's PATH (contract tests only). */
    ripgrep: string;
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const cache = cacheDir();
  const run = await createRunDir(cache);
  const remove = () => rm(run, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  try {
    for (const version of versionsUnderTest())
      await ensureOpencode(version, cache, { runDir: run });
    let ripgrep: string;
    try {
      ripgrep = await ensureRipgrep(cache, run);
    } catch (error) {
      throw new Error(
        `the contract tests need ripgrep ${RIPGREP.version} on OpenCode's PATH (#404): ` +
          `without it OpenCode downloads one, which the backstop blocks: ` +
          `${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    const version = spawnSync(join(ripgrep, 'rg'), ['--version'], { encoding: 'utf8' });
    if (!version.stdout?.startsWith(`ripgrep ${RIPGREP.version}`)) {
      throw new Error(
        `the contract tests need ripgrep ${RIPGREP.version} on OpenCode's PATH (#404), but ` +
          `${join(ripgrep, 'rg')} --version gave ${JSON.stringify(version.stdout || version.error?.message || version.stderr)}`,
      );
    }
    project.provide('run', run);
    project.provide('ripgrep', ripgrep);
  } catch (error) {
    await remove();
    throw error;
  }
  return remove;
}

/**
 * The tested versions of opencode-versions.json, or only $OPENCODE_VERSION (as `targets` of
 * versions.ts, which runs in the test files: it reads the run directory with `inject`).
 */
function versionsUnderTest(): string[] {
  const tested = readVersions().tested.map((entry) => entry.version);
  const only = process.env.OPENCODE_VERSION;
  if (only && !tested.includes(only)) {
    throw new Error(`OPENCODE_VERSION=${only} is not a tested version (${tested.join(', ')})`);
  }
  return only ? [only] : tested;
}
