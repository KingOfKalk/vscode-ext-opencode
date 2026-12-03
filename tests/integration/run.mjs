// Integration tests (SPEC-DIST-05): the .vsix in a real VS Code under Xvfb, with a real OpenCode
// (OPENCODE_VERSION of shared.mjs) and the mock LLM of the contract tests, in an isolated HOME.
// driver.ts runs in the extension host: it records the connections of the extension host
// (SPEC-PLAT-05 AC-1) and runs suite.ts, which drives the extension through commands and quits VS
// Code in the end. Phase 1 is a session; phase 2 starts VS Code again on the same profile.
// Usage: npm run test:integration -- [--vscode <min|stable|X.Y.Z>] [--report <file>] [<file.vsix>]
// --vscode: `stable` (default) is the latest stable release. Without a .vsix it builds and packages
// one. `--report` writes a JSON report for ci-summary.mjs.
import { build } from 'esbuild';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { cacheDir, ensureOpencode } from '../../scripts/opencode.mjs';
import { describeFailure, ensureVscode, resolveVersion } from '../../scripts/vscode.mjs';
import {
  cleanEnv,
  installVsix,
  killGroup,
  QUIET_FLAGS,
  QUIET_SETTINGS,
  run,
  spawnGroup,
  startXvfb,
  vscodeFlags,
} from '../../scripts/vscode-run.mjs';
import { hostProblems, problems, toReport } from '../smoke/results.mjs';
import { instancePorts, logDirs, readHostLog, readOwnLog } from './results.mjs';
import { FILES, OPENCODE_VERSION, PHASES } from './shared.mjs';

/** @typedef {import('../smoke/results.mjs').CheckResult} CheckResult */
/** @typedef {import('../smoke/results.mjs').Stage} Stage */

const ROOT = resolve(import.meta.dirname, '../..');
const CACHE = process.env.VSCODE_TEST_CACHE ?? join(ROOT, '.vscode-test');
const TIMEOUT_MS = 5 * 60_000;

/** @type {Set<import('node:child_process').ChildProcess>} */
const children = new Set();

function killAll() {
  for (const { pid } of children) killGroup(pid);
}

/**
 * Runs VS Code until it ends, then ends the rest of its process group (and with it OpenCode, if
 * the extension left it behind).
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
      killGroup(vscode.pid);
      resolve({ ending: `a timeout after ${TIMEOUT_MS / 1000} s`, output });
    }, TIMEOUT_MS);
    vscode.once('error', reject);
    vscode.once('exit', (code, signal) => {
      clearTimeout(timer);
      killGroup(vscode.pid);
      children.delete(vscode);
      resolve({ ending: signal ?? `exit ${String(code)}`, output });
    });
  });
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
 * Bundles the driver and the suite for the extension host, into a copy of the driver extension,
 * and the mock LLM and the connection checks for this process.
 * @param {string} dir the run directory
 */
async function bundle(dir) {
  const driver = join(dir, 'driver');
  mkdirSync(driver);
  cpSync(join(ROOT, 'tests/integration/driver/package.json'), join(driver, 'package.json'));
  const common = /** @type {const} */ ({
    bundle: true,
    platform: 'node',
    target: 'node20',
    logLevel: 'warning',
  });
  await build({
    ...common,
    entryPoints: {
      extension: join(ROOT, 'tests/integration/driver.ts'),
    },
    outdir: driver,
    format: 'cjs',
    external: ['vscode'],
  });
  await build({
    ...common,
    entryPoints: {
      mock: join(ROOT, 'tests/integration/mock.ts'),
      connections: join(ROOT, 'tests/integration/connections.ts'),
    },
    outdir: join(dir, 'outside'),
    outExtension: { '.js': '.mjs' },
    format: 'esm',
  });
  /** @type {typeof import('./mock.ts')} */
  const mock = await import(pathToFileURL(join(dir, 'outside', 'mock.mjs')).href);
  /** @type {typeof import('./connections.ts')} */
  const connections = await import(pathToFileURL(join(dir, 'outside', 'connections.mjs')).href);
  return { mock, connections };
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
    options: { report: { type: 'string' }, vscode: { type: 'string', default: 'stable' } },
  });
  if (positionals.length > 1) throw new Error('expected at most one .vsix');
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  if (positionals.length === 0) run(process.execPath, [join(ROOT, 'scripts/package.mjs')]);
  const vsix = resolve(positionals[0] ?? join(ROOT, `${manifest.name}-${manifest.version}.vsix`));
  if (!existsSync(vsix)) throw new Error(`${vsix} does not exist`);
  const version = await resolveVersion(values.vscode, manifest.engines.vscode);
  const opencode = await ensureOpencode(OPENCODE_VERSION, cacheDir());
  const display = await startXvfb({ onSpawn: (child) => children.add(child) });
  const vscode = await ensureVscode(version, CACHE);

  // Not os.tmpdir(): VS Code does not start with a profile under a long path.
  const dir = mkdtempSync('/tmp/vsi-');
  const extensions = join(dir, 'extensions');
  const profile = join(dir, 'profile');
  const home = join(dir, 'home');
  const workspace = join(dir, 'workspace');
  for (const folder of [extensions, home, workspace]) mkdirSync(folder);
  mkdirSync(join(profile, 'User'), { recursive: true });
  const settings = { ...QUIET_SETTINGS, 'opencode.binaryPath': opencode };
  writeFileSync(join(profile, 'User', 'settings.json'), JSON.stringify(settings));
  installVsix(vscode, vscodeFlags(profile, extensions), vsix, cleanEnv(home));
  const { mock, connections } = await bundle(dir);
  const llm = await mock.startIntegrationMock(dir);
  // OpenCode reads its user config from the isolated HOME: the mock is its only provider.
  mock.writeOpencodeConfig(home, llm.url);
  const env = {
    ...cleanEnv(home),
    DISPLAY: display,
    // The extension passes its environment on to OpenCode (SPEC-INST-03).
    [mock.KEY_VARIABLE]: 'mock-key',
    // No models.dev: the catalog in the binary is enough for the mock provider.
    OPENCODE_DISABLE_MODELS_FETCH: '1',
  };

  console.log(
    `Running the integration tests in VS Code ${version} with OpenCode ${OPENCODE_VERSION}, in ${dir}`,
  );
  const startTime = Date.now();
  /** @type {Stage[]} */
  const stages = [];
  /** @type {string[]} */
  const tails = [];
  try {
    for (const phase of PHASES) {
      writeFileSync(join(dir, FILES.phase), String(phase));
      const before = logDirs(profile);
      const { ending, output } = await runVscode(
        join(vscode, 'code'),
        [
          ...vscodeFlags(profile, extensions),
          ...QUIET_FLAGS,
          `--extensionDevelopmentPath=${join(dir, 'driver')}`,
          workspace,
        ],
        env,
      );
      const logs = logDirs(profile).filter((name) => !before.includes(name));
      const hostLog = logs.map((name) => readHostLog(profile, name)).join('');
      const ownLog = logs.map((name) => readOwnLog(profile, name)).join('');

      /** @type {CheckResult[]} none if the suite did not start */
      const results = readJson(join(dir, FILES.results(phase))) ?? [];
      const passed = results.length > 0 && results.every(({ status }) => status === 'passed');
      const recordFile = join(dir, FILES.connections(phase));
      const records = connections.parseRecords(
        existsSync(recordFile) ? readFileSync(recordFile, 'utf8') : '',
      );
      // The suite quits VS Code in the end, whatever the results.
      const endedWell = ending === 'exit 0';
      const outside = [
        ...(results.length === 0 ? ['The suite did not start.'] : []),
        ...(!endedWell && results.every(({ status }) => status !== 'failed')
          ? [`VS Code ended with ${ending}.`]
          : []),
        ...(hostLog === '' ? ['There is no extension host log.'] : []),
        ...hostProblems(hostLog).map((entry) => `Extension host log: ${entry}`),
        ...problems(ownLog).map((entry) => `"OpenCode" log: ${entry}`),
        // SPEC-PLAT-05 AC-1, over the whole phase, the end of the extension included.
        ...(results.length === 0
          ? []
          : connections
              .connectionProblems(records, instancePorts(ownLog))
              .map((problem) => `Network: ${problem}`)),
      ];
      console.log(`Phase ${String(phase)} (${ending}):`);
      print(results);
      for (const line of outside) console.error(line);
      stages.push({
        file: `tests/integration/suite.ts (phase ${String(phase)})`,
        results,
        message: outside.join('\n'),
      });
      if (!passed || outside.length > 0) {
        tails.push(
          `--- Phase ${String(phase)}, end of: extension host log ---\n${tail(hostLog)}`,
          `--- Phase ${String(phase)}, end of: "OpenCode" log ---\n${tail(ownLog)}`,
          `--- Phase ${String(phase)}, end of: output of VS Code ---\n${tail(output)}`,
        );
        // Phase 2 needs what phase 1 left behind.
        break;
      }
    }
  } finally {
    await llm.close();
  }
  const skipped = PHASES.slice(stages.length).map((phase) => ({
    file: `tests/integration/suite.ts (phase ${String(phase)})`,
    results: [],
    message: 'Not run: an earlier phase failed.',
  }));

  if (values.report !== undefined) {
    writeFileSync(
      values.report,
      JSON.stringify(toReport([...stages, ...skipped], startTime, Date.now())),
    );
  }

  if (skipped.length > 0 || tails.length > 0) {
    for (const text of tails) console.error(`\n${text}`);
    console.error(`\nThe integration tests failed. All files: ${dir}`);
    return 1;
  }
  killAll();
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    console.warn(`Warning: could not remove ${dir}: ${describeFailure(error)}`);
  }
  console.log('The integration tests passed.');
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
