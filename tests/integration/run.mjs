// Integration tests (SPEC-DIST-05): the .vsix in a real VS Code (Linux: under Xvfb; Windows and
// macOS: on their desktop), with a real OpenCode
// (OPENCODE_VERSION of shared.mjs) and the mock LLM of the contract tests, in an isolated HOME and
// environment. driver.ts runs in the extension host: it records the connections of the extension
// host (SPEC-PLAT-05 AC-1), runs the canaries in phase 1, runs suite.ts, which drives the extension
// through commands, and quits VS Code in the end. Phase 1 is a session; phase 2 starts VS Code
// again on the same profile. OpenCode never reaches a real provider (#411, as the contract tests,
// #404): VS Code's environment, which the extension passes on, has the backstop and pins the mock
// in OPENCODE_CONFIG_CONTENT; the suite checks both on the OpenCode the extension started and
// guards its steps.
// Usage: npm run test:integration -- [--vscode <min|stable|X.Y.Z>] [--report <file>] [<file.vsix>]
// --vscode: `stable` (default) is the latest stable release. Without a .vsix it builds and packages
// one. `--report` writes a JSON report for ci-summary.mjs.
import { build } from 'esbuild';
import dgram from 'node:dgram';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { cacheDir, ensureOpencode } from '../../scripts/opencode.mjs';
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
  listProcesses,
  makeRunDir,
  needsXvfb,
  processCount,
  QUIET_FLAGS,
  QUIET_SETTINGS,
  run,
  runProcesses,
  spawnGroup,
  startXvfb,
  sweepProcesses,
  vscodeFlags,
} from '../../scripts/vscode-run.mjs';
import { hostProblems, problems, toReport } from '../smoke/results.mjs';
import {
  firstLogTime,
  instancePids,
  instancePorts,
  logDirs,
  readHostLog,
  readOwnLog,
  withoutCredentials,
} from './results.mjs';
import { launcherEnv, launcherKind, launcherName, nodeScript, shScript } from './launcher.mjs';
import { CANARIES, EDITED, FILES, OPENCODE_VERSION, PHASES, TAGGED_CANARIES } from './shared.mjs';

/** @typedef {import('../smoke/results.mjs').CheckResult} CheckResult */
/** @typedef {import('../smoke/results.mjs').Stage} Stage */
/** @typedef {import('./shared.mjs').CanaryPorts} CanaryPorts */
/** @typedef {import('./shared.mjs').RecorderState} RecorderState */

const ROOT = resolve(import.meta.dirname, '../..');
const CACHE = process.env.VSCODE_TEST_CACHE ?? join(ROOT, '.vscode-test');
const TIMEOUT_MS = 5 * 60_000;
/** How long OpenCode may take to end after VS Code ended. */
const INSTANCE_END_MS = 5000;

/** @type {Set<import('node:child_process').ChildProcess>} */
const children = new Set();
/** @type {Set<number>} The OpenCode instances of the phase that ran, each the first of its group. */
const instances = new Set();
/**
 * Windows (#455): what names the processes of this run in their command lines, set once the paths
 * are known. `run`: the run directory (the profile, the launcher, the workspace: every process of
 * the run); `instance`: the launcher and the folder of the OpenCode binary unpacked for this run
 * (the instances only).
 * @type {{ run: string[], instance: string[] }}
 */
const markers = { run: [], instance: [] };

function killAll() {
  if (process.platform === 'win32') {
    // A child that has not exited still has its PID. The rest by command line, never by an
    // instance PID of the log, which may belong to another process by now (#455): those of the
    // run and of the instances, which can outlive their launcher (an orphaned opencode.exe, #466).
    for (const child of children) child.kill();
    try {
      sweepProcesses([...markers.run, ...markers.instance]);
    } catch (error) {
      console.warn(`Warning: could not end the processes of the run: ${describeFailure(error)}`);
    }
    return;
  }
  for (const { pid } of children) killGroup(pid);
  for (const pid of instances) killGroup(pid);
}

/**
 * Runs VS Code until it ends, then ends the rest of its process group. OpenCode is not in it: the
 * extension starts it in a group of its own, so `endInstances` waits for it.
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
      // Windows: Code.exe only; `endInstances` ends the rest by command line (#455).
      if (process.platform === 'win32') vscode.kill();
      else killGroup(vscode.pid);
      resolve({ ending: `a timeout after ${TIMEOUT_MS / 1000} s`, output });
    }, TIMEOUT_MS);
    vscode.once('error', reject);
    vscode.once('exit', (code, signal) => {
      clearTimeout(timer);
      // Not on Windows: the process is gone, and its PID may belong to another one by now;
      // `endInstances` ends the rest there.
      if (process.platform !== 'win32') killGroup(vscode.pid);
      children.delete(vscode);
      resolve({ ending: signal ?? `exit ${String(code)}`, output });
    });
  });
}

/**
 * Makes the workspace a Git repository with the files of `EDITED`, committed: OpenCode's snapshots
 * need one, and without them no step names the files it changed (SPEC-CHG-08). No user or system
 * Git config is read.
 * @param {string} workspace
 * @param {string} emptyConfig an empty file, the "global" Git config (`/dev/null` is no file on Windows)
 */
function repository(workspace, emptyConfig) {
  for (const { name, before } of Object.values(EDITED))
    writeFileSync(join(workspace, name), before);
  const git = (/** @type {string[]} */ ...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Integration', '-c', 'user.email=integration@example.invalid', ...args],
      {
        cwd: workspace,
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyConfig },
        stdio: 'ignore',
      },
    );
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'init');
}

/**
 * The loopback ports of the canaries of driver.ts: per TCP canary a server that closes every
 * connection at once, and for UDP a socket that drops what it gets. A lookup needs none.
 * @returns {Promise<{ ports: CanaryPorts, close: () => void }>}
 */
async function startCanaryServers() {
  /** @type {(() => void)[]} */
  const closers = [];
  /** @type {Record<string, number>} */
  const ports = {};
  for (const kind of CANARIES) {
    if (kind === 'dns.lookup') continue;
    if (kind === 'dgram.send') {
      const socket = dgram.createSocket('udp4');
      closers.push(() => socket.close());
      await new Promise((resolve) => socket.bind(0, '127.0.0.1', () => resolve(undefined)));
      ports[kind] = socket.address().port;
    } else {
      const server = createServer((socket) => socket.destroy());
      closers.push(() => server.close());
      await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
      ports[kind] = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    }
  }
  return {
    ports: /** @type {CanaryPorts} */ (ports),
    close: () => {
      for (const close of closers) close();
    },
  };
}

/**
 * The address of the stray provider (`STRAY`, #411): a server on 127.0.0.2 (loopback, but not in
 * NO_PROXY) that counts connections and closes each at once, without an answer. With the backstop
 * nothing may reach it.
 * @returns {Promise<{ url: string, connections: () => number, close: () => void }>}
 */
async function startStrayRecorder() {
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise((resolve, reject) => {
    server.once('error', (error) => {
      const { code } = /** @type {NodeJS.ErrnoException} */ (error);
      reject(
        code === 'EADDRNOTAVAIL'
          ? new Error(
              'this machine has no 127.0.0.2; on macOS add it: sudo ifconfig lo0 alias 127.0.0.2 up',
              { cause: error },
            )
          : error,
      );
    });
    server.listen(0, '127.0.0.2', () => resolve(undefined));
  });
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.2:${String(port)}/v1`,
    connections: () => connections,
    close: () => server.close(),
  };
}

/**
 * Whether a process still runs; a zombie (ended, not yet reaped) does not. Linux and macOS: on
 * Windows a PID may belong to another process by now (`endInstancesByCommandLine`).
 * @param {number} pid
 */
function running(pid) {
  // /proc shows a zombie; on macOS a signal of 0 only asks whether the process is there (the
  // instances are children of launchd by now, which reaps them).
  if (process.platform !== 'linux') {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM';
    }
  }
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
    // "pid (name) state …": the name may hold spaces and parentheses.
    const state = stat.slice(stat.lastIndexOf(')') + 2).charAt(0);
    return state !== 'Z' && state !== 'X';
  } catch {
    return false;
  }
}

/**
 * After VS Code ended: waits for the OpenCode instances of the phase to end (the extension stops
 * them when VS Code ends), then kills the group of each one still running. Windows:
 * `endInstancesByCommandLine`.
 * @param {readonly number[]} pids from the "OpenCode" log of the phase
 * @returns {Promise<string[]>} a problem per instance that had to be killed
 */
async function endInstances(pids) {
  if (process.platform === 'win32') return endInstancesByCommandLine();
  for (const pid of pids) instances.add(pid);
  const end = Date.now() + INSTANCE_END_MS;
  while (pids.some(running) && Date.now() < end) await sleep(100);
  const left = pids.filter(running);
  for (const pid of pids) {
    killGroup(pid);
    instances.delete(pid);
  }
  return left.map(
    (pid) =>
      `OpenCode (pid ${String(pid)}) still ran ${String(INSTANCE_END_MS / 1000)} s after VS Code ended; the runner killed it.`,
  );
}

/**
 * `endInstances` on Windows (#455), by command line instead of PID: a PID of the log may belong
 * to another process by now, and `taskkill /T` on it would end that one's tree. The instances are
 * the processes whose command line names the launcher or the OpenCode of this run, and what they
 * started; the runner waits for them to end, then ends the rest. Then it ends every other process
 * whose command line names the run directory: helpers of Code.exe that outlive it hold files of
 * the profile, which the next phase needs.
 * @returns {Promise<string[]>} the problems: instances that had to be ended, processes that could
 *   not be ended
 */
async function endInstancesByCommandLine() {
  const end = Date.now() + INSTANCE_END_MS;
  let left = runProcesses(listProcesses(), markers.instance);
  while (left.length > 0 && Date.now() < end) {
    await sleep(250);
    left = runProcesses(listProcesses(), markers.instance);
  }
  /** @type {string[]} */
  const found = [];
  if (left.length > 0) {
    const stuck = sweepProcesses(markers.instance).left;
    const ending =
      stuck.length === 0
        ? 'the runner ended it.'
        : `the runner could not end ${describeProcesses(stuck)}.`;
    found.push(
      `OpenCode (${describeProcesses(left)}) still ran ${String(INSTANCE_END_MS / 1000)} s after VS Code ended; ${ending}`,
    );
  }
  const { ended, left: rest } = sweepProcesses(markers.run);
  if (ended.length > 0) {
    console.log(
      `Ended ${processCount(ended.length)} of the run that outlived VS Code: ${describeProcesses(ended)}`,
    );
  }
  if (rest.length > 0) {
    found.push(
      `${describeProcesses(rest)} of the run could not be ended: they may hold the profile.`,
    );
  }
  return found;
}

/**
 * The OpenCode the extension starts (`opencode.binaryPath`): a launcher that holds the start of the
 * server until the driver has written its recorder state of the phase (#370), then starts the
 * real binary. In phase 2 the restored Sessions view activates the extension before `*` activates
 * the driver, by a few milliseconds locally and by up to a second on a slow runner; without the
 * hold, the instance could run, and be connected to, before the recording started. `--version`
 * (the check of the extension) is not held. The hold ends after `HOLD_MS` whatever happens, so a
 * driver that never records fails the phase at `recorderProblems`, not by a timeout of the
 * extension. Linux: an sh script that `exec`s the binary (same process, group and environment;
 * the guard reads the environment from /proc). macOS and Windows (and Linux with
 * INTEGRATION_LAUNCHER=node): `hold.mjs`, which also writes the environment of the instance for the
 * guard, started by an sh script (macOS) or a `.cmd` (Windows; the extension ends its tree). The
 * `.cmd` holds no path: it reads them from the variables of `env`, which VS Code and so the
 * extension pass on (#455).
 * @param {string} dir the run directory
 * @param {string} binary the real OpenCode
 * @returns {{ file: string, env: Record<string, string> }} the path of the launcher, the variables
 *   it needs
 */
function holdingBinary(dir, binary) {
  const file = join(dir, launcherName());
  const sh = launcherKind() === 'sh';
  const paths = {
    node: process.execPath,
    hold: join(ROOT, 'tests/integration/hold.mjs'),
    dir,
    binary,
  };
  writeFileSync(file, sh ? shScript({ dir, binary }) : nodeScript(paths));
  chmodSync(file, 0o755);
  return { file, env: sh ? {} : launcherEnv(paths) };
}

/**
 * The problems of the driver's recording in one phase: it must have written every record, and
 * started in time. In phase 1 before the extension activated and checked for an instance. In
 * phase 2 the restored Sessions view activates the extension, which checks at once, before `*`
 * activates the driver; there the recording must have started before the instance ran, since its
 * address is known only from then: no connection to it is missed (`holdingBinary` fixes the
 * order), but one elsewhere in those first milliseconds would be. Phase 1 runs the same code
 * from the start.
 * @param {RecorderState | undefined} state
 * @param {string} ownLog the "OpenCode" log of the phase
 * @param {number} phase
 * @returns {string[]}
 */
function recorderProblems(state, ownLog, phase) {
  if (state === undefined) return ['the driver did not start to record'];
  /** @type {[text: string, what: string][]} */
  const moments =
    phase === 1
      ? [
          [' activated; ', 'the extension activated'],
          ['Instance state: checking', 'the extension checked for an instance'],
        ]
      : [['Instance state: running', 'the instance ran']];
  return [
    ...(state.failures > 0
      ? [`the driver could not write ${String(state.failures)} records of connections`]
      : []),
    ...moments.flatMap(([text, what]) => {
      const time = firstLogTime(ownLog, text);
      if (time === undefined) return [`the "OpenCode" log does not say when ${what}`];
      return state.startedAt <= time
        ? []
        : [
            `the recording started ${String(state.startedAt - time)} ms after ${what}: it may have missed connections`,
          ];
    }),
  ];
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
  const display = needsXvfb()
    ? await startXvfb({ onSpawn: (child) => children.add(child) })
    : undefined;
  const vscode = await ensureVscode(version, CACHE);

  // A short path: VS Code does not start with a profile under a long one.
  const dir = makeRunDir('vsi-');
  const extensions = join(dir, 'extensions');
  const profile = join(dir, 'profile');
  const home = join(dir, 'home');
  const workspace = join(dir, 'workspace');
  for (const folder of [extensions, home, workspace]) mkdirSync(folder);
  const emptyConfig = join(dir, 'gitconfig');
  writeFileSync(emptyConfig, '');
  repository(workspace, emptyConfig);
  mkdirSync(join(profile, 'User'), { recursive: true });
  // The workspace is a Git repository for OpenCode's snapshots (SPEC-CHG-08); the Git extension
  // of VS Code stays off, as it was in a folder without one.
  const launcher = holdingBinary(dir, opencode);
  markers.run = [dir];
  markers.instance = [launcher.file, dirname(opencode)];
  const settings = {
    ...QUIET_SETTINGS,
    'git.enabled': false,
    'opencode.binaryPath': launcher.file,
  };
  writeFileSync(join(profile, 'User', 'settings.json'), JSON.stringify(settings));
  // Nothing of OpenCode's own variables or of real providers' credentials gets in.
  const isolated = withoutCredentials(cleanEnv(home));
  installVsix(vscode, vscodeFlags(profile, extensions), vsix, isolated);
  const { mock, connections } = await bundle(dir);
  const llm = await mock.startIntegrationMock(dir);
  const canaries = await startCanaryServers();
  writeFileSync(join(dir, FILES.canaries), JSON.stringify(canaries.ports));
  // A UDP socket and a lookup have no port in the records: their canaries are told by the tag.
  const canaryList = CANARIES.map((kind) =>
    TAGGED_CANARIES.includes(kind) ? { kind } : { kind, port: canaries.ports[kind] },
  );
  const stray = await startStrayRecorder();
  // The MCP server of phase 1 that needs a login (#429): every request is 401, on 127.0.0.1.
  const login = await mock.startMcpHttp('unauthorized');
  /**
   * The environment of VS Code in a phase: phase 1 configures the MCP servers (n, one of them
   * needing a login), phase 2 none (#429).
   * @param {number} phase
   */
  const envOf = (phase) => {
    const env = {
      ...isolated,
      ...(display === undefined ? {} : { DISPLAY: display }),
      // The paths of the `.cmd` launcher (Windows), which holds none itself (#455).
      ...launcher.env,
      // The extension passes its environment on to OpenCode (SPEC-INST-03).
      [mock.KEY_VARIABLE]: 'mock-key',
      // No models.dev: the catalog in the binary is enough for the mock provider.
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      // The highest config layer pins the mock; the extension adds its keys to it (SPEC-CFG-01).
      OPENCODE_CONFIG_CONTENT: mock.opencodeConfig(
        llm.url,
        stray.url,
        phase === 1
          ? {
              node: process.execPath,
              script: join(ROOT, 'tests/contract/fixtures/mcp-stdio.mjs'),
              loginUrl: login.url,
            }
          : undefined,
      ),
      // The backstop of #404, for VS Code and so for the extension's OpenCode.
      ...mock.BACKSTOP,
    };
    // Refused before VS Code starts (#411); the suite checks the environment the extension's
    // OpenCode really has before it sends anything.
    mock.assertBackstop(env);
    mock.assertMockOnly({ home, config: join(home, '.config') }, env);
    return env;
  };
  // Both before the first start: a config the checks refuse stops the run before VS Code starts.
  const envs = { 1: envOf(1), 2: envOf(2) };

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
        vscodeExecutable(vscode),
        [
          ...vscodeFlags(profile, extensions),
          ...QUIET_FLAGS,
          // #429: the "OpenCode" log at debug, so the suite sees the Status view read again on Refresh.
          `--log=${manifest.publisher}.${manifest.name}:debug`,
          `--extensionDevelopmentPath=${join(dir, 'driver')}`,
          workspace,
        ],
        envs[phase],
      );
      const logs = logDirs(profile).filter((name) => !before.includes(name));
      const hostLog = logs.map((name) => readHostLog(profile, name)).join('');
      const ownLog = logs.map((name) => readOwnLog(profile, name)).join('');
      const leftOver = await endInstances(instancePids(ownLog));

      /** @type {CheckResult[]} none if the suite did not start */
      const results = readJson(join(dir, FILES.results(phase))) ?? [];
      const passed = results.length > 0 && results.every(({ status }) => status === 'passed');
      const recordFile = join(dir, FILES.connections(phase));
      const records = connections.parseRecords(
        existsSync(recordFile) ? readFileSync(recordFile, 'utf8') : '',
      );
      /** @type {RecorderState | undefined} */
      const state = readJson(join(dir, FILES.recorder(phase)));
      // SPEC-PLAT-05 AC-1, over the whole phase, the end of the extension included. The canaries
      // are the control of phase 1.
      const verdict = connections.judgeConnections(
        records,
        instancePorts(ownLog),
        phase === 1 ? canaryList : [],
      );
      // The driver quits VS Code in the end, whatever the results.
      const endedWell = ending === 'exit 0';
      const outside = [
        ...(results.length === 0 ? ['The suite did not start.'] : []),
        ...(!endedWell && results.every(({ status }) => status !== 'failed')
          ? [`VS Code ended with ${ending}.`]
          : []),
        ...(hostLog === '' ? ['There is no extension host log.'] : []),
        ...hostProblems(hostLog).map((entry) => `Extension host log: ${entry}`),
        ...problems(ownLog).map((entry) => `"OpenCode" log: ${entry}`),
        ...leftOver,
        ...recorderProblems(state, ownLog, phase).map((problem) => `Network: ${problem}`),
        ...(results.length === 0 ? [] : verdict.problems.map((problem) => `Network: ${problem}`)),
        ...(stray.connections() > 0
          ? [
              `Network: the stray provider got ${String(stray.connections())} connections: a request went past the backstop (#411).`,
            ]
          : []),
      ];
      const { total, instance, canaries: canaryCount } = verdict.counts;
      console.log(`Phase ${String(phase)} (${ending}):`);
      console.log(
        `${String(total)} connections recorded, ${String(instance)} to instance ports, ${String(canaryCount)} canaries`,
      );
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
    canaries.close();
    stray.close();
    await login.close();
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
