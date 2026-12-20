// Smoke tests: installs the .vsix into an empty profile of a real VS Code and starts it (Linux: under
// Xvfb; Windows and macOS: on their desktop). suite.ts runs in the extension host (test mode) and checks that the extension is installed,
// activates and has its command.
// Usage: npm run test:smoke -- [--vscode <min|stable|X.Y.Z>] [--report <file>] [<file.vsix>]
// --vscode: `min` (default) is the version in `engines.vscode`, `stable` the latest stable release.
// Without a .vsix it builds and packages one. `--report` writes a JSON report for ci-summary.mjs.
import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  describeFailure,
  ensureVscode,
  resolveVersion,
  vscodeExecutable,
} from '../../scripts/vscode.mjs';
import {
  cleanEnv,
  describeProcesses,
  installVsix,
  killGroup,
  makeRunDir,
  needsXvfb,
  processCount,
  QUIET_FLAGS,
  QUIET_SETTINGS,
  run,
  spawnGroup,
  startXvfb,
  sweepProcesses,
  vscodeFlags,
} from '../../scripts/vscode-run.mjs';
import {
  hostProblems,
  LOGS,
  problems,
  readChannelLog,
  readLog,
  toReport,
  VIEW_CHECK,
  withoutExpectedProblems,
} from './results.mjs';

/** @typedef {import('./results.mjs').CheckResult} CheckResult */

const ROOT = resolve(import.meta.dirname, '../..');
const CACHE = process.env.VSCODE_TEST_CACHE ?? join(ROOT, '.vscode-test');
const TIMEOUT_MS = 5 * 60_000;

/** @type {Set<import('node:child_process').ChildProcess>} */
const children = new Set();
/** Windows (#455): the run directory, which every process of the run names in its command line. */
let runDir = '';

function killAll() {
  if (process.platform === 'win32') {
    // A child that has not exited still has its PID; the rest by command line, not `taskkill /T`.
    for (const child of children) child.kill();
    try {
      sweepProcesses(runDir === '' ? [] : [runDir]);
    } catch (error) {
      console.warn(`Warning: could not end the processes of the run: ${describeFailure(error)}`);
    }
    return;
  }
  for (const { pid } of children) killGroup(pid);
}

/**
 * Ends VS Code and Xvfb with everything in their process groups (Windows: the processes of the
 * run), then removes the run directory. A rest that cannot be removed is a warning: the tests have
 * passed.
 * @param {string} dir
 */
function cleanUp(dir) {
  killAll();
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    console.warn(`Warning: could not remove ${dir}: ${describeFailure(error)}`);
  }
}

/**
 * Runs VS Code until it ends, then ends the rest of its process group.
 * @param {string} command
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<{ ending: string, output: string }>} ending: 'exit 0' if all is well
 */
function runVscode(command, args, env) {
  const vscode = spawnGroup(command, args, env);
  children.add(vscode);
  let output = '';
  const collect = (/** @type {Buffer} */ data) => (output += String(data));
  vscode.stdout?.on('data', collect);
  vscode.stderr?.on('data', collect);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      // Windows: Code.exe only; `endLeftovers` ends the rest by command line (#455).
      if (process.platform === 'win32') vscode.kill();
      else killGroup(vscode.pid);
      resolve({ ending: `a timeout after ${TIMEOUT_MS / 1000} s`, output });
    }, TIMEOUT_MS);
    vscode.once('error', reject);
    vscode.once('exit', (code, signal) => {
      clearTimeout(timer);
      // Its zygote and utility processes must not outlive it. Not on Windows: the process is gone
      // and its PID may belong to another one by now; `endLeftovers` ends the rest there.
      if (process.platform !== 'win32') killGroup(vscode.pid);
      children.delete(vscode);
      resolve({ ending: signal ?? `exit ${String(code)}`, output });
    });
  });
}

/**
 * Windows, after VS Code ended (#455): ends the processes of the run that outlived it, found by
 * their command line (helpers of Code.exe hold files of the profile). Elsewhere `runVscode` has
 * ended its process group.
 */
function endLeftovers() {
  const { ended, left } = sweepProcesses(runDir === '' ? [] : [runDir]);
  if (ended.length > 0) {
    console.log(
      `Ended ${processCount(ended.length)} of the run that outlived VS Code: ${describeProcesses(ended)}`,
    );
  }
  if (left.length > 0) console.warn(`Warning: could not end ${describeProcesses(left)} of the run`);
}

/** @param {string} text */
function tail(text, lines = 40) {
  return text.trimEnd().split('\n').slice(-lines).join('\n');
}

/**
 * Parses a JSON file; undefined if it does not exist.
 * @param {string} file
 */
function readJson(file) {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
}

/**
 * Bundles suite.ts for the extension host, into a copy of the empty extension it runs in.
 * @param {string} to where the extension goes
 */
async function bundleSuite(to) {
  mkdirSync(to);
  cpSync(join(ROOT, 'tests/smoke/driver/package.json'), join(to, 'package.json'));
  await build({
    entryPoints: [join(ROOT, 'tests/smoke/suite.ts')],
    outfile: join(to, 'suite.js'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['vscode'],
    logLevel: 'warning',
  });
}

/** @param {readonly CheckResult[]} results */
function print(results) {
  for (const { name, status, error } of results) {
    console.log(`${status.padEnd(7)} ${name}`);
    if (error !== undefined) console.log(error.replace(/^/gm, '        '));
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { report: { type: 'string' }, vscode: { type: 'string', default: 'min' } },
  });
  if (positionals.length > 1) throw new Error('expected at most one .vsix');
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  if (positionals.length === 0) run(process.execPath, [join(ROOT, 'scripts/package.mjs')]);
  const vsix = resolve(positionals[0] ?? join(ROOT, `${manifest.name}-${manifest.version}.vsix`));
  if (!existsSync(vsix)) throw new Error(`${vsix} does not exist`);
  const version = await resolveVersion(values.vscode, manifest.engines.vscode);
  const display = needsXvfb()
    ? await startXvfb({ onSpawn: (child) => children.add(child) })
    : undefined;
  const vscode = await ensureVscode(version, CACHE);

  // A short path: VS Code does not start with a profile under a long one.
  const dir = makeRunDir('vsx-');
  runDir = dir;
  const extensions = join(dir, 'extensions');
  const profile = join(dir, 'profile');
  const driver = join(dir, 'driver');
  const home = join(dir, 'home');
  const workspace = join(dir, 'workspace');
  for (const folder of [extensions, home, workspace]) mkdirSync(folder);
  mkdirSync(join(profile, 'User'), { recursive: true });
  // A binary that does not exist: a machine with OpenCode on its PATH must not start a real
  // instance when the view container opens, so the binary check fails the same way everywhere.
  const settings = {
    ...QUIET_SETTINGS,
    'opencode.binaryPath': join(dir, 'no-opencode', 'opencode'),
  };
  writeFileSync(join(profile, 'User', 'settings.json'), JSON.stringify(settings));
  installVsix(vscode, vscodeFlags(profile, extensions), vsix, cleanEnv(home));
  await bundleSuite(driver);

  console.log(`Running the smoke tests in VS Code ${version}, in ${dir}`);
  const startTime = Date.now();
  const { ending, output } = await runVscode(
    vscodeExecutable(vscode),
    [
      ...vscodeFlags(profile, extensions),
      ...QUIET_FLAGS,
      `--extensionDevelopmentPath=${driver}`,
      `--extensionTestsPath=${join(driver, 'suite.js')}`,
      workspace,
    ],
    { ...cleanEnv(home), ...(display === undefined ? {} : { DISPLAY: display }) },
  );
  endLeftovers();

  /** @type {CheckResult[]} none if the suite did not start */
  const results = readJson(join(dir, 'results.json')) ?? [];
  const hostLog = readLog(profile, LOGS.host);
  // The "OpenCode" channel (SPEC-PLAT-04): activated without OpenCode, it logs no error. Only
  // opening the view container (the last check) starts the instance (SPEC-INST-02 AC-2), and
  // then, as `opencode.binaryPath` names no file, the extension logs that it was not found
  // (SPEC-INST-01); `withoutExpectedProblems` allows exactly that, and only after the check passed.
  const ownLog = readChannelLog(profile, 'OpenCode');
  const viewChecked = results.some(
    ({ name, status }) => name === VIEW_CHECK && status === 'passed',
  );
  const outside = [
    ...(results.length === 0 ? ['The suite did not start.'] : []),
    ...(ending !== 'exit 0' && results.every(({ status }) => status !== 'failed')
      ? [`VS Code ended with ${ending}.`]
      : []),
    ...(hostLog === '' ? ['There is no extension host log.'] : []),
    ...hostProblems(hostLog).map((entry) => `Extension host log: ${entry}`),
    ...(results.length > 0 && !ownLog.includes('activated; the server starts on first use')
      ? ['The "OpenCode" log has no activation line.']
      : []),
    ...withoutExpectedProblems(problems(ownLog), { viewChecked }).map(
      (entry) => `"OpenCode" log: ${entry}`,
    ),
  ];
  print(results);
  for (const line of outside) console.error(line);

  if (values.report !== undefined) {
    const stage = { file: 'tests/smoke/suite.ts', results, message: outside.join('\n') };
    writeFileSync(values.report, JSON.stringify(toReport([stage], startTime, Date.now())));
  }

  if (results.some(({ status }) => status !== 'passed') || outside.length > 0) {
    console.error(`\n--- End of: extension host log ---\n${tail(hostLog)}`);
    console.error(`\n--- End of: "OpenCode" log ---\n${tail(ownLog)}`);
    console.error(`\n--- End of: output of VS Code ---\n${tail(output)}`);
    console.error(`\nThe smoke tests failed. All files: ${dir}`);
    return 1;
  }
  cleanUp(dir);
  console.log('The smoke tests passed.');
  return 0;
}

process.on('exit', killAll);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(1));
try {
  process.exit(await main());
} catch (error) {
  console.error(describeFailure(error));
  process.exit(1);
}
