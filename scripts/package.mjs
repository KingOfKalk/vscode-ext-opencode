// Build, then vsce. Any failing step stops the script with a non-zero exit code.
// Usage: npm run package [-- --commit <sha>]; the release job runs `node scripts/package.mjs`.
// Both steps run with the Node of this script and by their path, not by a name on PATH: `npm run`
// puts node_modules/.bin first there, and any installed package can have a command called `node`.
//
// `--commit <sha>`: the commit under test, which only ci.yml passes. The packaged package.json then
// has `build.commit`, which "OpenCode: Show Version" names. A local or release build has none.
// vsce packages package.json as it is on disk, so the file has the field while vsce runs only; the
// original is written back afterwards, also after a failure or an interrupt.
import { spawnSync } from 'node:child_process';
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
 * @param {string} name for the log
 * @param {string} file
 * @param {string[]} args
 */
function run(name, file, args = []) {
  console.log(`> ${[name, ...args].join(' ')}`);
  const result = spawnSync(process.execPath, [file, ...args], {
    cwd: ROOT,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  if (result.error) throw new Failure(`cannot run ${name}: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Failure(`${name} failed (${result.signal ?? `exit ${String(result.status)}`})`);
  }
}

/**
 * Runs `work` while package.json has `build.commit`, then writes the original file back.
 * @param {string} commit
 * @param {() => void} work
 */
function withBuildCommit(commit, work) {
  const file = join(ROOT, 'package.json');
  const original = readFileSync(file, 'utf8');
  const manifest = JSON.parse(original);
  // An interrupt reaches vsce too, which then fails; the listeners keep this process alive until
  // the file is written back.
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const ignore = () => {};
  for (const signal of signals) process.on(signal, ignore);
  try {
    writeFileSync(file, `${JSON.stringify({ ...manifest, build: { commit } }, undefined, 2)}\n`);
    work();
  } finally {
    writeFileSync(file, original);
    for (const signal of signals) process.off(signal, ignore);
  }
}

function main() {
  const commit = commitArgument(process.argv.slice(2));
  const vsce = vscePath();
  run('esbuild.mjs', join(ROOT, 'esbuild.mjs'));
  // --no-dependencies: everything is bundled. stdin is closed so vsce can never wait for an answer.
  const packageVsix = () => run('vsce', vsce, ['package', '--no-dependencies']);
  if (commit === undefined) packageVsix();
  else withBuildCommit(commit, packageVsix);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Failure ? error.message : error);
  process.exitCode = 1;
}
