// A `git` that OpenCode finds first on its PATH and that waits before it runs the real one, while
// the test says so (#354). OpenCode's revert stage restores the files with Git before it answers;
// the delay makes "the stage request is still running" a state the test waits for, not a window it
// hopes to hit. Linux and macOS only, like the contract tests that use it (a `sh` script).
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Sandbox } from './harness';

export interface SlowGit {
  /** The `env` to start OpenCode with (`StartOptions.env`): the shim's directory first on PATH. */
  env: Record<string, string>;
  /** From now on every `git` of OpenCode waits `seconds` first. */
  slow(seconds: number): void;
  /** From now on `git` runs at once. */
  fast(): void;
  /** How many `git` calls have started waiting since `slow` was first called. */
  waiting(): number;
}

export function slowGit(sandbox: Sandbox): SlowGit {
  const dir = join(sandbox.root, 'slow-git');
  mkdirSync(dir, { recursive: true });
  const delay = join(dir, 'delay');
  const calls = join(dir, 'calls');
  const script = join(dir, 'git');
  writeFileSync(
    script,
    [
      '#!/bin/sh',
      `if [ -f '${delay}' ]; then`,
      `  echo x >> '${calls}'`,
      `  sleep "$(cat '${delay}')"`,
      'fi',
      `PATH="\${PATH#'${dir}':}"`,
      'exec git "$@"',
      '',
    ].join('\n'),
  );
  chmodSync(script, 0o755);
  return {
    env: { PATH: `${dir}:${process.env.PATH ?? ''}` },
    slow: (seconds) => {
      writeFileSync(delay, String(seconds));
    },
    fast: () => {
      rmSync(delay, { force: true });
    },
    waiting: () => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').length - 1 : 0),
  };
}
