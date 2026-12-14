// A `git` that OpenCode finds first on its PATH and that holds the calls the test names until the
// test releases them (#354). OpenCode's revert stage restores the files with Git before it answers;
// holding the stage's own Git call makes "the stage request is still running" a state the test
// waits for and ends, not a window it hopes to hit: no fixed sleep anywhere. Every call's arguments
// are logged, so a test waits for the call it means and not for some other Git work of OpenCode.
// Linux and macOS only, like the contract tests that use it (a `sh` script).
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openCodePath, type Sandbox } from './harness';

export interface SlowGit {
  /** The `env` to start OpenCode with (`StartOptions.env`): the shim's directory first on PATH. */
  env: Record<string, string>;
  /**
   * From now on a `git` whose arguments (`"$*"`) match `pattern`, a `sh` `case` pattern such as
   * `*checkout*`, waits until {@link release}. Other calls run at once.
   */
  hold(pattern: string): void;
  /** Ends the hold: the waiting calls go on, new ones run at once. */
  release(): void;
  /** The held calls so far (each one's arguments), also those already released. */
  held(): string[];
  /** The arguments of every `git` call so far, one entry per call (for diagnosis). */
  calls(): string[];
}

/**
 * The Git call of a revert stage that only the stage makes: it looks the reverted file up in the
 * snapshot's tree (`ls-tree -z <tree> -- :(literal)<path>`), after OpenCode's busy check and
 * before the revert is stored. Logged on 2.4.1, 2.4.2 and 2.4.3 alike; a turn's snapshot, the turn
 * diffs and the VCS watcher run `diff-files`, `ls-files`, `write-tree`, `diff` and `rev-parse`.
 */
export const STAGE_RESTORE = '* ls-tree *';

/** The lines of a log file the shim appends to; none without the file. */
const lines = (file: string): string[] =>
  existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(0, -1) : [];

/** Single quotes for `sh`. */
const quoted = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

export function slowGit(sandbox: Sandbox): SlowGit {
  const dir = join(sandbox.root, 'slow-git');
  mkdirSync(dir, { recursive: true });
  const hold = join(dir, 'hold');
  const calls = join(dir, 'calls');
  const held = join(dir, 'held');
  // The real Git by its absolute path, found once here (the shim's directory is not on this
  // process's PATH): the shim never looks itself up again, whatever OpenCode does to PATH.
  const git = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  if (!git.startsWith('/')) throw new Error(`no git on PATH: ${git}`);
  const script = join(dir, 'git');
  writeFileSync(
    script,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> ${quoted(calls)}`,
      `if [ -f ${quoted(hold)} ]; then`,
      `  pattern=$(cat ${quoted(hold)})`,
      '  case "$*" in',
      '    $pattern)',
      `      printf '%s\\n' "$*" >> ${quoted(held)}`,
      `      while [ -f ${quoted(hold)} ]; do sleep 0.05; done`,
      '      ;;',
      '  esac',
      'fi',
      `exec ${quoted(git)} "$@"`,
      '',
    ].join('\n'),
  );
  chmodSync(script, 0o755);
  return {
    // The PATH of the harness keeps the ripgrep of the run (#404).
    env: { PATH: `${dir}:${openCodePath() ?? ''}` },
    hold: (pattern) => {
      writeFileSync(hold, pattern);
    },
    release: () => {
      rmSync(hold, { force: true });
    },
    held: () => lines(held),
    calls: () => lines(calls),
  };
}
