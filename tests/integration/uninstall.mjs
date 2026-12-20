// The uninstall test (SPEC-INST-14, NFR-REL-07.1, NFR-REL-07.2, #430): the .vsix in a real VS Code
// under Xvfb with the newest tested OpenCode, in an isolated HOME. Phase `empty`: a window without a
// folder starts an instance, so the global storage holds `no-workspace.db`. Phase `session`: the
// extension starts its instance with a new session in a workspace (no prompt is sent; the mock LLM
// is pinned and the backstop of #404 is on all the same, as in run.mjs). While it runs,
// `code --uninstall-extension` removes the extension; then VS Code quits. Phases `after` (the
// workspace) and `again` (a window without a folder): VS Code starts twice more on the same
// profile; at each start the runner waits until VS Code's clean-up of the uninstalled extension
// has settled (#472). Fails if an OpenCode process is left, if the extension still loads, if the
// user's OpenCode configuration changed, or if VS Code treats the extension's folders in
// `globalStorage`, `workspaceStorage` and the extensions directory otherwise than its rule
// (`EXPECTED_STAGES`, SPEC-INST-14 AC-2). Linux only.
// Usage: npm run test:uninstall -- [--vscode <min|stable|X.Y.Z>] [<file.vsix>]
import { build } from 'esbuild';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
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
import { instancePids, logDirs, readOwnLog, withoutCredentials } from './results.mjs';
import { FILES, OPENCODE_VERSION } from './shared.mjs';
import {
  cleanupLines,
  cleanupStage,
  EXPECTED_STAGES,
  markedEntries,
  UNINSTALL_FILES,
} from './uninstall-shared.mjs';

/** @typedef {import('./uninstall-shared.mjs').UninstallReport} UninstallReport */

const ROOT = resolve(import.meta.dirname, '../..');
const CACHE = process.env.VSCODE_TEST_CACHE ?? join(ROOT, '.vscode-test');
const TIMEOUT_MS = 4 * 60_000;
/** How long OpenCode may take to end after VS Code ended (as run.mjs). */
const INSTANCE_END_MS = 5000;
/** A provider address nothing listens on: the stray provider of `opencodeConfig` is never used here. */
const NOWHERE = 'http://127.0.0.2:9/v1';

/**
 * How long VS Code's clean-up of the uninstalled extension may take at a start before the test
 * fails (#472); it runs in the shared process right after the start, within seconds.
 */
const CLEANUP_MS = 60_000;
/**
 * How long a stage other than `removed` must hold before the runner takes it as settled: the
 * clean-up reads `.obsolete` once, right at the start, so a mark it missed stays (#472).
 */
const SETTLE_MS = 5000;
/** The suffix of an extension folder VS Code is deleting (`DELETED_FOLDER_POSTFIX`). */
const DELETING = '.vsctmp';

/** @type {Set<import('node:child_process').ChildProcess>} */
const children = new Set();
/** @type {Set<number>} */
const instances = new Set();

function killAll() {
  for (const { pid } of children) killGroup(pid);
  for (const pid of instances) killGroup(pid);
}

/**
 * Whether a process runs; a zombie does not (as run.mjs).
 * @param {number} pid
 */
function running(pid) {
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2).charAt(0);
    return state !== 'Z' && state !== 'X';
  } catch {
    return false;
  }
}

/**
 * The processes of this run whose command line contains `text` (this process aside): with `home`
 * as their HOME, so another run or session using the same cached binary does not count.
 * @param {string} text
 * @param {string} home
 * @returns {number[]}
 */
function processesWith(text, home) {
  /** @type {number[]} */
  const found = [];
  for (const name of readdirSync('/proc')) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid === process.pid) continue;
    try {
      const command = readFileSync(`/proc/${name}/cmdline`, 'utf8').replaceAll('\0', ' ');
      if (command.includes(text) && running(pid) && environmentOf(pid).HOME === home) {
        found.push(pid);
      }
    } catch {
      // Gone in between.
    }
  }
  return found;
}

/**
 * The environment of a process, from /proc.
 * @param {number} pid
 * @returns {NodeJS.ProcessEnv}
 */
function environmentOf(pid) {
  const raw = readFileSync(`/proc/${String(pid)}/environ`, 'utf8');
  return Object.fromEntries(
    raw
      .split('\0')
      .filter((entry) => entry.includes('='))
      .map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]),
  );
}

/**
 * The number of files below a folder.
 * @param {string} dir
 * @returns {number}
 */
function fileCount(dir) {
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isDirectory()) count++;
  }
  return count;
}

/**
 * The entries of `dir` named like the extension ID, whatever their case (VS Code lowercases the
 * folder in `globalStorage`).
 * @param {string} dir
 * @param {string} id
 * @returns {string[]}
 */
function named(dir, id) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.toLowerCase() === id.toLowerCase())
    .map((name) => join(dir, name));
}

/**
 * Where the extension and its storage are now.
 * @param {string} profile
 * @param {string} extensions
 * @param {string} id
 */
function storageState(profile, extensions, id) {
  const user = join(profile, 'User');
  const workspaces = join(user, 'workspaceStorage');
  const workspaceFolders = existsSync(workspaces)
    ? readdirSync(workspaces).flatMap((hash) => named(join(workspaces, hash), id))
    : [];
  const globalFolders = named(join(user, 'globalStorage'), id);
  const obsolete = join(extensions, '.obsolete');
  const marked = markedEntries(
    existsSync(obsolete) ? readFileSync(obsolete, 'utf8') : undefined,
    id,
  );
  const extensionFolders = readdirSync(extensions).filter(
    (name) =>
      name.toLowerCase().startsWith(`${id.toLowerCase()}-`) && !name.endsWith(DELETING),
  );
  return {
    stage: cleanupStage({
      marked: marked.length > 0,
      extensionFolder: extensionFolders.length > 0,
      globalStorage: globalFolders.length > 0,
    }),
    marked,
    extensionFolders,
    globalStorage: globalFolders.map((dir) => ({
      dir,
      files: fileCount(dir),
      database: existsSync(join(dir, 'opencode', 'no-workspace.db')),
    })),
    workspaceStorage: workspaceFolders.map((dir) => ({
      dir,
      files: fileCount(dir),
      database: existsSync(join(dir, 'opencode', 'opencode.db')),
      // What VS Code keeps next to it (its `workspace.json` names the folder of the workspace).
      besides: readdirSync(join(dir, '..')).sort(),
    })),
  };
}

/**
 * Every file below `dir` with its bytes: what "byte-identical" compares, for a folder that may not
 * exist.
 * @param {string} dir
 */
function fingerprint(dir) {
  if (!existsSync(dir)) return 'absent';
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .sort()
    .map((name) => {
      const path = join(dir, name);
      const stats = statSync(path);
      return stats.isDirectory() ? `${name}/` : `${name} ${readFileSync(path).toString('base64')}`;
    })
    .join('\n');
}

/**
 * Starts VS Code and resolves when it has ended.
 * @param {string} command
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 */
function startVscode(command, args, env) {
  const vscode = spawnGroup(command, args, env);
  children.add(vscode);
  let output = '';
  vscode.stdout?.on('data', (data) => (output += String(data)));
  vscode.stderr?.on('data', (data) => (output += String(data)));
  /** @type {Promise<string>} */
  const ended = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      killGroup(vscode.pid);
      resolve(`a timeout after ${String(TIMEOUT_MS / 1000)} s`);
    }, TIMEOUT_MS);
    vscode.once('error', reject);
    vscode.once('exit', (code, signal) => {
      clearTimeout(timer);
      killGroup(vscode.pid);
      children.delete(vscode);
      resolve(signal ?? `exit ${String(code)}`);
    });
  });
  return { ended, output: () => output };
}

/**
 * Waits until `file` exists or `ended` settles; true if the file came.
 * @param {string} file
 * @param {Promise<string>} ended
 */
async function fileOrEnd(file, ended) {
  let over = false;
  void ended.then(() => (over = true));
  while (!existsSync(file)) {
    if (over) return existsSync(file);
    await sleep(100);
  }
  return true;
}

/**
 * The "OpenCode" log of the starts of VS Code since `before`.
 * @param {string} profile
 * @param {string[]} before
 */
function ownLogSince(profile, before) {
  return logDirs(profile)
    .filter((name) => !before.includes(name))
    .map((name) => readOwnLog(profile, name))
    .join('');
}

/**
 * The lines of every VS Code log of the profile (each start's `main.log`, `sharedprocess.log`, …)
 * that tell how VS Code removes the uninstalled extension, keyed by `<start>/<file>` (#472).
 * @param {string} profile
 * @param {string} id
 */
function cleanupLog(profile, id) {
  const root = join(profile, 'logs');
  /** @type {Record<string, string[]>} */
  const found = {};
  if (!existsSync(root)) return found;
  for (const start of readdirSync(root).sort()) {
    const dir = join(root, start);
    if (!statSync(dir).isDirectory()) continue;
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith('.log')) continue;
      const lines = cleanupLines(readFileSync(join(dir, name), 'utf8'), id);
      if (lines.length > 0) found[`${start}/${name}`] = lines;
    }
  }
  return found;
}

/**
 * Waits until VS Code's clean-up of the uninstalled extension has settled at this start (#472):
 * until the stage is `removed`, or one of `stages` that has held for `SETTLE_MS`; at most
 * `CLEANUP_MS`, or until VS Code ends. Returns the last state read and how long it took.
 * @param {() => ReturnType<typeof storageState>} read
 * @param {readonly string[]} stages
 * @param {Promise<string>} ended
 */
async function settled(read, stages, ended) {
  let over = false;
  void ended.then(() => (over = true));
  const start = Date.now();
  let state = read();
  let since = Date.now();
  while (Date.now() - start < CLEANUP_MS && !over) {
    if (state.stage === 'removed' && stages.includes('removed')) break;
    if (stages.includes(state.stage) && Date.now() - since >= SETTLE_MS) break;
    await sleep(200);
    const next = read();
    if (next.stage !== state.stage) since = Date.now();
    state = next;
  }
  return { state, ms: Date.now() - start };
}

/**
 * Parses a JSON file; undefined if it does not exist.
 * @param {string} file
 */
function readJson(file) {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
}

/** @param {string} dir the run directory */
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
    entryPoints: { extension: join(ROOT, 'tests/integration/uninstall-driver.ts') },
    outdir: driver,
    format: 'cjs',
    external: ['vscode'],
  });
  await build({
    ...common,
    entryPoints: { mock: join(ROOT, 'tests/integration/mock.ts') },
    outdir: join(dir, 'outside'),
    outExtension: { '.js': '.mjs' },
    format: 'esm',
  });
  /** @type {typeof import('./mock.ts')} */
  return import(pathToFileURL(join(dir, 'outside', 'mock.mjs')).href);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { vscode: { type: 'string', default: 'stable' } },
  });
  if (positionals.length > 1) throw new Error('expected at most one .vsix');
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const id = `${String(manifest.publisher)}.${String(manifest.name)}`;
  if (positionals.length === 0) run(process.execPath, [join(ROOT, 'scripts/package.mjs')]);
  const vsix = resolve(positionals[0] ?? join(ROOT, `${manifest.name}-${manifest.version}.vsix`));
  if (!existsSync(vsix)) throw new Error(`${vsix} does not exist`);
  const version = await resolveVersion(values.vscode, manifest.engines.vscode);
  const opencode = await ensureOpencode(OPENCODE_VERSION, cacheDir());
  const display = await startXvfb({ onSpawn: (child) => children.add(child) });
  const vscode = await ensureVscode(version, CACHE);

  const dir = mkdtempSync('/tmp/vsu-');
  const extensions = join(dir, 'extensions');
  const profile = join(dir, 'profile');
  const home = join(dir, 'home');
  const workspace = join(dir, 'workspace');
  for (const folder of [extensions, home, workspace]) mkdirSync(folder);
  writeFileSync(join(workspace, 'README.md'), '# Uninstall test\n');
  mkdirSync(join(profile, 'User'), { recursive: true });
  writeFileSync(
    join(profile, 'User', 'settings.json'),
    JSON.stringify({ ...QUIET_SETTINGS, 'git.enabled': false, 'opencode.binaryPath': opencode }),
  );
  const isolated = withoutCredentials(cleanEnv(home));
  const flags = vscodeFlags(profile, extensions);
  installVsix(vscode, flags, vsix, isolated);
  const mock = await bundle(dir);
  const llm = await mock.startIntegrationMock(dir);
  const env = {
    ...isolated,
    DISPLAY: display,
    [mock.KEY_VARIABLE]: 'mock-key',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_CONFIG_CONTENT: mock.opencodeConfig(llm.url, NOWHERE),
    ...mock.BACKSTOP,
  };
  const sandbox = { home, config: join(home, '.config') };
  mock.assertBackstop(env);
  mock.assertMockOnly(sandbox, env);
  // A user config, as an OpenCode user has one; without it OpenCode itself creates an empty
  // `~/.config/opencode` at its start (2.5.1, observed by this test, #430), which is not the
  // extension's doing. It pins nothing: the mock comes from OPENCODE_CONFIG_CONTENT.
  const userConfig = join(home, '.config', 'opencode');
  mkdirSync(userConfig, { recursive: true });
  writeFileSync(
    join(userConfig, 'opencode.json'),
    '{\n  "$schema": "https://opencode.ai/config.json"\n}\n',
  );
  const configBefore = fingerprint(userConfig);
  const workspaceBefore = fingerprint(workspace);

  console.log(`Uninstall test in VS Code ${version} with OpenCode ${OPENCODE_VERSION}, in ${dir}`);
  /** @type {string[]} */
  const problems = [];
  /** @type {Record<string, unknown>} */
  const observed = { vscode: version, opencode: OPENCODE_VERSION };
  const code = join(vscode, 'code');
  const launch = [...flags, ...QUIET_FLAGS, `--extensionDevelopmentPath=${join(dir, 'driver')}`];
  const cli = join(vscode, 'resources/app/out/cli.js');

  /**
   * Starts VS Code in `phase` (with `folder` open, else a window without a folder).
   * @param {string} phase
   * @param {string | undefined} folder
   * @param {string[]} [extra] more flags
   */
  const startPhase = (phase, folder, extra = []) => {
    writeFileSync(join(dir, UNINSTALL_FILES.phase), phase);
    rmSync(join(dir, UNINSTALL_FILES.ready), { force: true });
    rmSync(join(dir, UNINSTALL_FILES.go), { force: true });
    const logs = logDirs(profile);
    const args = [...launch, ...extra, ...(folder === undefined ? [] : [folder])];
    const started = startVscode(code, args, env);
    return { ...started, pids: () => instancePids(ownLogSince(profile, logs)) };
  };

  /**
   * The phase's instance: exactly one, running, with the backstop and the mock (#411, as the suite
   * checks it); added to `instances`, which `killAll` ends.
   * @param {string} phase
   * @param {number[]} pids
   */
  const checkInstance = (phase, pids) => {
    for (const pid of pids) instances.add(pid);
    if (pids.length !== 1 || !running(pids[0] ?? 0)) {
      problems.push(
        `${phase}: expected one running OpenCode instance, found ${JSON.stringify(pids)}.`,
      );
    }
    for (const pid of pids.filter(running)) {
      const own = environmentOf(pid);
      try {
        mock.assertBackstop(own);
        mock.assertMockOnly(sandbox, own);
      } catch (error) {
        problems.push(`${phase}: OpenCode ${String(pid)}: ${describeFailure(error)}`);
      }
    }
  };

  /**
   * After VS Code of `phase` ended: its instances must end within `INSTANCE_END_MS` (NFR-REL-07.1).
   * @param {string} phase
   * @param {string} ending
   * @param {number[]} pids
   */
  const checkEnded = async (phase, ending, pids) => {
    if (ending !== 'exit 0') problems.push(`${phase}: VS Code ended with ${ending}.`);
    const end = Date.now() + INSTANCE_END_MS;
    while (pids.some(running) && Date.now() < end) await sleep(100);
    for (const pid of pids.filter(running)) {
      problems.push(
        `${phase}: OpenCode (pid ${String(pid)}) still ran ${String(INSTANCE_END_MS / 1000)} s after VS Code ended (NFR-REL-07.1).`,
      );
    }
    /** @type {UninstallReport | undefined} */
    const report = readJson(join(dir, UNINSTALL_FILES.report(phase)));
    if (report === undefined) problems.push(`${phase}: the driver wrote no report.`);
    if (report?.error) problems.push(`${phase}: the driver failed: ${report.error}`);
    return report;
  };

  try {
    // Phase `empty`: a window without a folder leaves the files of such windows in the global
    // storage (`no-workspace.db`).
    const empty = startPhase('empty', undefined);
    if (!(await fileOrEnd(join(dir, UNINSTALL_FILES.ready), empty.ended))) {
      problems.push('empty: the driver did not get the session ready.');
    }
    const emptyPids = empty.pids();
    checkInstance('empty', emptyPids);
    writeFileSync(join(dir, UNINSTALL_FILES.go), '');
    const emptyReport = await checkEnded('empty', await empty.ended, emptyPids);
    if (emptyReport && !emptyReport.installed)
      problems.push('empty: the extension was not installed.');
    if (emptyReport && emptyReport.released !== true)
      problems.push('empty: the driver was not released.');

    // Phase `session`: the instance runs; the extension is uninstalled under it; VS Code quits.
    const session = startPhase('session', workspace);
    if (!(await fileOrEnd(join(dir, UNINSTALL_FILES.ready), session.ended))) {
      problems.push('session: the driver did not get the session ready.');
    }
    const pids = session.pids();
    checkInstance('session', pids);
    const beforeState = storageState(profile, extensions, id);
    observed.beforeUninstall = beforeState;
    run(code, [cli, ...flags, '--uninstall-extension', id], {
      env: { ...isolated, ELECTRON_RUN_AS_NODE: '1' },
      timeoutMs: 120_000,
    });
    // Informational: whether `code --uninstall-extension` marked the extension for removal (#472).
    observed.afterUninstall = storageState(profile, extensions, id);
    await sleep(2000);
    // Informational: whether VS Code ended the extension (and so its instance) by itself.
    observed.runningAfterUninstall = pids.filter(running).length;
    writeFileSync(join(dir, UNINSTALL_FILES.go), '');
    const first = await checkEnded('session', await session.ended, pids);
    if (first && !first.installed) problems.push('session: the extension was not installed.');
    if (first && first.released !== true) {
      problems.push('session: the driver was not released after the uninstall.');
    }
    observed.afterSession = storageState(profile, extensions, id);

    /**
     * Phases `after` and `again`: VS Code starts again (with `folder`, else a window without a
     * folder). The extension must not load and nothing may start. The runner waits until VS
     * Code's clean-up of the uninstalled extension has settled, then checks its stage against
     * `EXPECTED_STAGES` (SPEC-INST-14 AC-2, #472), at the release and again after VS Code quit.
     * At log level debug, so the shared process logs the clean-up's decision (`vscodeLog` of the
     * report); the extension is gone, so no OpenCode starts whose log level would follow it.
     * @param {'after' | 'again'} phase
     * @param {string | undefined} folder
     */
    const restart = async (phase, folder) => {
      const started = startPhase(phase, folder, ['--log=debug']);
      if (!(await fileOrEnd(join(dir, UNINSTALL_FILES.ready), started.ended))) {
        problems.push(`${phase}: the driver did not start.`);
      }
      const expected = EXPECTED_STAGES[phase];
      const { state, ms } = await settled(
        () => storageState(profile, extensions, id),
        expected,
        started.ended,
      );
      writeFileSync(join(dir, UNINSTALL_FILES.go), '');
      const report = await checkEnded(phase, await started.ended, []);
      if (
        report?.installed ||
        report?.extensions.some((each) => each.toLowerCase() === id.toLowerCase())
      ) {
        problems.push(
          `${phase}: the extension still loads after the uninstall: ${JSON.stringify(report)}`,
        );
      }
      if (report && report.released !== true) {
        problems.push(`${phase}: the driver was not released.`);
      }
      const pids = started.pids();
      if (pids.length > 0) {
        problems.push(`${phase}: OpenCode started after the uninstall: ${JSON.stringify(pids)}`);
      }
      const quit = storageState(profile, extensions, id);
      observed[phase] = { settledAfterMs: ms, atRelease: state, afterQuit: quit };
      for (const [when, each] of /** @type {const} */ ([
        ['at the release', state],
        ['after VS Code quit', quit],
      ])) {
        if (!expected.includes(each.stage)) {
          problems.push(
            `${phase}: VS Code ${version} left the uninstalled extension "${each.stage}" ${when}, expected ${expected.map((stage) => `"${stage}"`).join(' or ')} (mark ${JSON.stringify(each.marked)}, extension folder ${String(each.extensionFolders.length)}, globalStorage ${String(each.globalStorage.length)}): update EXPECTED_STAGES, SPEC-INST-14 and the user guide.`,
          );
        }
        if (each.workspaceStorage.length === 0) {
          problems.push(
            `${phase}: VS Code ${version} removed the extension's workspaceStorage folder ${when}: update SPEC-INST-14 and the user guide.`,
          );
        }
      }
    };

    // Phase `after`: VS Code starts again with the workspace; phase `again`: once more, in a
    // window without a folder (the clean-up runs at every start, whatever the window).
    await restart('after', workspace);
    await restart('again', undefined);
    observed.vscodeLog = cleanupLog(profile, id);
    const left = processesWith(opencode, home);
    if (left.length > 0) problems.push(`OpenCode processes are left: ${JSON.stringify(left)}`);
    const configNow = fingerprint(userConfig);
    if (configNow !== configBefore) {
      // Names only, never the contents.
      const names = (/** @type {string} */ text) =>
        text.split('\n').map((line) => line.split(' ')[0]);
      problems.push(
        `~/.config/opencode changed (NFR-REL-07.2): before ${JSON.stringify(names(configBefore))}, now ${JSON.stringify(names(configNow))}.`,
      );
    }
    if (fingerprint(workspace) !== workspaceBefore) problems.push('The workspace folder changed.');
    const mockLog = readJson(join(dir, FILES.mockLog));
    if ((mockLog?.served ?? 0) > 0) problems.push('The mock LLM served a request: none was sent.');

    // The data whose fate the test records must have been there before the uninstall.
    if (!beforeState.workspaceStorage.some((entry) => entry.database)) {
      problems.push('The session left no database in workspaceStorage: the test proves nothing.');
    }
    if (!beforeState.globalStorage.some((entry) => entry.database)) {
      problems.push(
        'The window without a folder left no database in globalStorage: the test proves nothing.',
      );
    }
  } finally {
    await llm.close();
  }
  console.log(JSON.stringify(observed, null, 2));
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    console.error(`\nThe uninstall test failed. All files: ${dir}`);
    return 1;
  }
  killAll();
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    console.warn(`Warning: could not remove ${dir}: ${describeFailure(error)}`);
  }
  console.log('The uninstall test passed.');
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
