// Build, then vsce. Any failing step stops the script with a non-zero exit code.
// Usage: npm run package [-- --commit <sha>]; the release job runs `node scripts/package.mjs`.
// Both steps run with the Node of this script and by their path, not by a name on PATH: `npm run`
// puts node_modules/.bin first there, and any installed package can have a command called `node`.
//
// `--commit <sha>`: the commit under test, which only ci.yml passes. The packaged package.json then
// has `build.commit`, which "OpenCode: Show Version" names. A local or release build has none.
// vsce packages package.json as it is on disk, so the file has the field while vsce runs only; the
// original is written back afterwards, also after a failure or an interrupt, which is then raised
// again.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const USAGE = 'usage: node scripts/package.mjs [--commit <40-character commit SHA>]';

/** A failure with a message of its own: printed without a stack. */
class Failure extends Error {}

/**
 * The commit of `--commit <sha>`, or undefined without arguments.
 * @param {readonly string[]} args
 * @returns {string | undefined}
 */
function commitArgument(args) {
  if (args.length === 0) return undefined;
  const [flag, commit] = args;
  if (args.length !== 2 || flag !== '--commit' || !/^[0-9a-f]{40}$/.test(commit ?? '')) {
    throw new Failure(USAGE);
  }
  return commit;
}

/**
 * The file behind the command `vsce`.
 * @returns {string}
 */
function vscePath() {
  const directory = join(ROOT, 'node_modules/@vscode/vsce');
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  const file = manifest.bin?.vsce;
  if (typeof file !== 'string') throw new Failure('@vscode/vsce has no command vsce');
  return join(directory, file);
}

/**
 * The step that runs, for an interrupt to pass on.
 * @type {import('node:child_process').ChildProcess | undefined}
 */
let running;

/**
 * Runs a step and waits for it, so that signal listeners run meanwhile.
 * @param {string} name for the log
 * @param {string} file
 * @param {string[]} args
 * @returns {Promise<void>}
 */
function run(name, file, args = []) {
  console.log(`> ${[name, ...args].join(' ')}`);
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [file, ...args], {
      cwd: ROOT,
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    running = child;
    child.on('error', (error) => {
      rejectRun(new Failure(`cannot run ${name}: ${error.message}`));
    });
    child.on('close', (code, signal) => {
      running = undefined;
      if (code === 0) resolveRun();
      else rejectRun(new Failure(`${name} failed (${signal ?? `exit ${String(code)}`})`));
    });
  });
}

/** Interrupts that must not leave package.json with the build commit behind. */
const SIGNALS = /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP']);

/**
 * Runs `work` while package.json has `build.commit`, then writes the original bytes back. An
 * interrupt meanwhile is passed on to the running step, and raised again once the file is back,
 * so the script ends by that signal and not with success.
 * @param {string} commit
 * @param {() => Promise<void>} work
 */
async function withBuildCommit(commit, work) {
  const file = join(ROOT, 'package.json');
  const original = readFileSync(file);
  const manifest = JSON.parse(original.toString('utf8'));
  /** @type {NodeJS.Signals | undefined} */
  let received;
  /** @param {NodeJS.Signals} signal */
  const interrupted = (signal) => {
    received ??= signal;
    running?.kill(signal);
  };
  for (const signal of SIGNALS) process.on(signal, interrupted);
  /** @type {{ error: unknown } | undefined} */
  let failure;
  try {
    writeFileSync(file, `${JSON.stringify({ ...manifest, build: { commit } }, undefined, 2)}\n`);
    await work();
  } catch (error) {
    failure = { error };
  } finally {
    writeFileSync(file, original);
    for (const signal of SIGNALS) process.off(signal, interrupted);
  }
  if (received !== undefined) {
    // Without listeners the signal ends the process as it would have without this function.
    process.kill(process.pid, received);
    throw new Failure(`interrupted (${received})`);
  }
  if (failure) throw failure.error;
}

async function main() {
  const commit = commitArgument(process.argv.slice(2));
  const vsce = vscePath();
  await run('esbuild.mjs', join(ROOT, 'esbuild.mjs'));
  // --no-dependencies: everything is bundled. stdin is closed so vsce can never wait for an answer.
  const packageVsix = () => run('vsce', vsce, ['package', '--no-dependencies']);
  if (commit === undefined) await packageVsix();
  else await withBuildCommit(commit, packageVsix);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Failure ? error.message : error);
  process.exitCode = 1;
}
