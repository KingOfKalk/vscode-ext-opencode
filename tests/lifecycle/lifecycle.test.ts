// The lifecycle of the own instance with the released OpenCode binary on Linux, macOS and Windows,
// without VS Code (issue #85): the extension's spawn code (src/instance/process.ts) and instance
// manager (src/instance/manager.ts) start it, keep it on the stdin lease, stop and restart it, and
// a parent process that stands in for the extension host is killed. Afterwards neither OpenCode
// nor anything it started may run (SPEC-INST-03, -05, -08, SPEC-INST-01 `.cmd`, SPEC-INST-15,
// FR-CON-07, NFR-REL-07.1, NFR-ENV-02). SPEC-INST-14 (#430): a session leaves the user's OpenCode
// configuration byte-identical, and the delete of a workspace's data stops the instance first.
import { type ChildProcess, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  checkBinary,
  type Command,
  launchCommand,
  terminalLaunch,
} from '../../src/instance/binary';
import { configContent, userContentOf } from '../../src/instance/configContent';
import { dataTargets, deleteData } from '../../src/instance/dataDelete';
import { InstanceManager } from '../../src/instance/manager';
import {
  type RunningInstance,
  type SpawnOptions,
  spawnInstance,
  StartError,
} from '../../src/instance/process';
import { databasePath } from '../../src/instance/workspace';
import { combinedText } from '../../src/instructions/combined';
import { InstructionsWriter } from '../../src/instructions/writer';
import {
  assertBackstop,
  assertMockOnly,
  cleanUp,
  cliEnvironment,
  eventually,
  prepare,
  type Sandbox,
  sleep,
} from '../contract/harness';
import { addToUserConfig, localServer, newMarker } from '../contract/mcp';
import { afterTool, both, fromUser, type MockLlm, notAfterTool } from '../contract/mock-llm';
import {
  descendants,
  describeProcesses,
  isAlive,
  listProcesses,
  type ProcessInfo,
  processesWith,
} from '../contract/processes';
import { target } from './target';

const { binary, version } = target();
const WINDOWS = process.platform === 'win32';

/**
 * SPEC-INST-05 AC-1: OpenCode and its children are gone this long after the parent died. 1 s on
 * Linux and macOS (the spec); 2 s on Windows, a margin for timing noise on hosted Windows runners
 * (observed at most 248 ms).
 */
const GONE_MS = WINDOWS ? 2_000 : 1_000;
/** How long the tests wait for a process to go before they give up, to report the time. */
const GIVE_UP_MS = 15_000;
/** How long `afterEach` waits for an instance or manager to stop before it names it and fails. */
const STOP_MS = 15_000;

/** What `afterEach` knows of a process it may have to kill. */
interface Seen {
  /** Windows: its creation time (FILETIME ticks), if the process list told it. */
  created?: bigint;
  /** Windows: a time at which it ran (FILETIME ticks): it was created before. */
  ranAt: bigint;
}

/**
 * Processes a test started or saw and has not yet seen gone, killed in `afterEach` if still
 * alive. A PID leaves the map as soon as it is seen gone. Windows reuses PIDs quickly, and a
 * reused one belongs to an unrelated process, maybe one the runner needs (issue #141): there
 * `afterEach` kills a PID only while the process list shows the same process (`isSameProcess`).
 */
const seen = new Map<number, Seen>();

/** Milliseconds since 1970 as Windows FILETIME ticks (100 ns since 1601). */
function fileTime(ms: number): bigint {
  return BigInt(ms) * 10_000n + 116_444_736_000_000_000n;
}

function see(pid: number, created?: bigint): void {
  seen.set(pid, { ...(created === undefined ? {} : { created }), ranAt: fileTime(Date.now()) });
}

/**
 * Whether `now`, the process with that PID in the list, is the one `afterEach` saw: the same
 * creation time, or without one, created before it was seen running. Linux and macOS give a PID
 * again only after a long round, and their lists carry no creation time: there the PID suffices.
 */
function isSameProcess(was: Seen, now: ProcessInfo | undefined): boolean {
  if (now === undefined) return false;
  if (now.created === undefined) return !WINDOWS;
  return was.created === undefined ? now.created <= was.ranAt : now.created === was.created;
}

/** `promise`, or an error that names `what` after `ms`: a stuck stop fails with a clear message. */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${what} did not end within ${String(ms)} ms`));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
/** The command-line markers of every shell tool command: what is left of them is killed too. */
const markers = new Set<string>();
const parents = new Set<ChildProcess>();
const instances = new Set<RunningInstance>();
const managers = new Set<InstanceManager>();
let scratch: string;
let parentScript: string;
/** A distinct number per child process command, so its command line finds it. */
let serial = 0;

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'opencode-lifecycle-'));
  parentScript = join(scratch, 'parent.mjs');
  await build({
    entryPoints: [join(import.meta.dirname, '..', 'contract', 'fixtures', 'parent.ts')],
    outfile: parentScript,
    bundle: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'warning',
  });
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

afterEach(async () => {
  for (const parent of parents) parent.kill('SIGKILL');
  parents.clear();
  const stops = await Promise.allSettled([
    ...[...managers].map((manager) =>
      within(
        manager.dispose(),
        STOP_MS,
        `the instance manager of OpenCode (PID ${String(manager.instance?.pid)})`,
      ),
    ),
    ...[...instances].map((instance) =>
      within(instance.stop(), STOP_MS, `OpenCode (PID ${String(instance.pid)})`),
    ),
  ]);
  managers.clear();
  instances.clear();
  // A test that failed before it listed the tree leaves the processes of its shell tools.
  const list = seen.size === 0 && markers.size === 0 ? [] : await listProcesses();
  const byPid = new Map(list.map((entry) => [entry.pid, entry]));
  const strays = list.filter(
    (entry) =>
      entry.pid !== process.pid && [...markers].some((marker) => entry.command.includes(marker)),
  );
  const ours = [...seen]
    .filter(([pid, was]) => isSameProcess(was, byPid.get(pid)))
    .map(([pid]) => pid);
  for (const pid of new Set([...ours, ...strays.map((entry) => entry.pid)])) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Gone in between.
    }
  }
  seen.clear();
  markers.clear();
  // Windows keeps files of a process open until it has gone: the sandbox goes after them.
  await cleanUp();
  const stuck = stops.filter((result) => result.status === 'rejected');
  if (stuck.length > 0) throw new Error(stuck.map((result) => String(result.reason)).join('\n'));
});

/** The spawn options the extension builds (host.ts), with the sandbox as workspace storage. */
function spawnOptions(sandbox: Sandbox, work = sandbox.work, command?: Command): SpawnOptions {
  // One database per workspace, as the workspace storage of VS Code.
  const db = join(sandbox.root, 'storage', basename(work), 'opencode', 'opencode.db');
  mkdirSync(dirname(db), { recursive: true });
  const env = cliEnvironment(sandbox);
  // The checks of the contract harness: the mock is the model, the backstop is on (#404).
  assertBackstop(env);
  assertMockOnly(sandbox, env);
  return {
    binary: command ?? { path: binary, shell: false },
    cwd: work,
    db,
    env,
    logLevel: 'INFO',
  };
}

async function start(options: SpawnOptions): Promise<RunningInstance> {
  const instance = await spawnInstance(options);
  instances.add(instance);
  watch(instance);
  return instance;
}

/** Adds the PID of an instance to `seen` until the instance has exited. */
function watch(instance: RunningInstance): void {
  const { pid } = instance;
  if (pid === undefined) return;
  see(pid);
  void instance.exited.then(() => seen.delete(pid));
}

async function api(
  instance: { url: string; authorization: string },
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(instance.url + path, {
    method,
    headers: {
      authorization: instance.authorization,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) as unknown };
  } catch {
    return { status: response.status, body: text };
  }
}

/**
 * A command that runs for hours in any shell OpenCode may use (sh, bash, cmd, PowerShell), and
 * the part of its command line that finds it.
 */
function sleeper(): { command: string; marker: string } {
  const seconds = String(9000 + (process.pid % 500) * 10 + serial++);
  return WINDOWS
    ? { command: `ping -n ${seconds} 127.0.0.1`, marker: `-n ${seconds} 127.0.0.1` }
    : { command: `sleep ${seconds}`, marker: `sleep ${seconds}` };
}

/**
 * A Node script that starts `count` sleepers and waits: n child processes of one shell tool,
 * whatever the shell. Node is on the PATH of the tests, which OpenCode passes on.
 */
function spawner(sandbox: Sandbox, count: number): { command: string; marker: string } {
  const one = sleeper();
  const script = join(sandbox.root, 'spawn-children.cjs');
  const [program, args] = WINDOWS
    ? ['ping', one.command.split(' ').slice(1)]
    : ['sleep', one.command.split(' ').slice(1)];
  writeFileSync(
    script,
    [
      "const { spawn } = require('node:child_process');",
      `for (let i = 0; i < ${String(count)}; i++) {`,
      `  spawn(${JSON.stringify(program)}, ${JSON.stringify(args)}, { stdio: 'ignore', windowsHide: true });`,
      '}',
      'setInterval(() => undefined, 60000);',
      '',
    ].join('\n'),
  );
  // Forward slashes: the same path in sh, cmd and PowerShell, and no escapes for bash.
  return { command: `node "${script.replaceAll('\\', '/')}"`, marker: one.marker };
}

/**
 * Lets the mock LLM call the shell tool with `command` in a new session and waits until `count`
 * processes with `marker` in their command line run.
 */
async function runShell(
  instance: { url: string; authorization: string },
  mock: MockLlm,
  directory: string,
  shell: { command: string; marker: string },
  count: number,
): Promise<void> {
  const created = await api(instance, 'POST', '/api/session', { location: { directory } });
  expect(created.status).toBe(200);
  markers.add(shell.marker);
  const tag = `RUN ${shell.marker}`;
  mock.script({
    kind: 'tools',
    when: both(fromUser(tag), notAfterTool),
    calls: [{ name: 'shell', args: { command: shell.command } }],
  });
  const sent = await api(
    instance,
    'POST',
    `/api/session/${(created.body as { data: { id: string } }).data.id}/prompt`,
    {
      text: tag,
    },
  );
  expect(sent.status).toBe(200);
  await eventually(
    `${String(count)} processes of "${shell.command}" run`,
    async () => ((await processesWith(shell.marker)).length >= count ? true : undefined),
    30_000,
  );
}

/**
 * `root` and every process below it, as the machine lists them now, `root` first. On Windows a
 * process that names a PID of the tree as its parent but is older than that process is not in
 * it: it was started by an earlier process with the same PID (issue #141). The test logs those.
 */
async function tree(root: number): Promise<ProcessInfo[]> {
  const list = await listProcesses();
  const stale: ProcessInfo[] = [];
  const found = [
    list.find((entry) => entry.pid === root) ?? { pid: root, ppid: 0, command: '' },
    ...descendants(root, list, stale),
  ];
  for (const entry of found) see(entry.pid, entry.created);
  if (stale.length > 0) {
    console.log(
      `${process.platform}: not in the tree of ${String(root)}, older than the process with ` +
        `their parent PID:\n${describeProcesses(stale)}`,
    );
  }
  return found;
}

/**
 * Polls until none of `processes` is alive. `took`: the milliseconds that took, or undefined
 * after `ms`; `left`: what still runs then. A PID seen gone leaves `seen` at once, so `afterEach`
 * never kills a reused one.
 */
async function goneAfter(
  processes: readonly ProcessInfo[],
  ms = GIVE_UP_MS,
): Promise<{ took: number | undefined; left: ProcessInfo[] }> {
  const started = Date.now();
  const left = new Map(processes.map((entry) => [entry.pid, entry]));
  for (;;) {
    for (const pid of left.keys()) {
      if (!isAlive(pid)) {
        left.delete(pid);
        seen.delete(pid);
      }
    }
    if (left.size === 0) return { took: Date.now() - started, left: [] };
    if (Date.now() - started > ms) return { took: undefined, left: [...left.values()] };
    await sleep(20);
  }
}

/** Fails with the processes of `processes` that still run after GIVE_UP_MS, by PID and command. */
async function expectGone(processes: readonly ProcessInfo[], what: string): Promise<void> {
  const { left } = await goneAfter(processes);
  if (left.length > 0) {
    throw new Error(
      `${what}: ${String(left.length)} of ${String(processes.length)} processes still run after ` +
        `${String(GIVE_UP_MS)} ms:\n${describeProcesses(left)}`,
    );
  }
}

/** Starts the stand-in extension host: it spawns OpenCode with the extension's code and waits. */
async function startParent(options: SpawnOptions) {
  const parent = spawn(process.execPath, [parentScript, JSON.stringify(options)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  parents.add(parent);
  let stderr = '';
  parent.stderr.on('data', (chunk: Buffer) => (stderr += String(chunk)));
  const line = await new Promise<string>((resolve, reject) => {
    createInterface({ input: parent.stdout }).once('line', resolve);
    parent.once('exit', (code) => {
      reject(new Error(`parent exited with ${String(code)}: ${stderr}`));
    });
  });
  const started = JSON.parse(line) as { url: string; password: string; pid: number };
  see(started.pid);
  return {
    parent,
    pid: started.pid,
    url: started.url,
    authorization: `Basic ${Buffer.from(`opencode:${started.password}`).toString('base64')}`,
  };
}

/**
 * SPEC-INST-05 AC-1: kills the parent and checks that `processes` (`tree`) and every process with
 * `marker` are gone within GONE_MS. Logs the time it took, which the spec names.
 */
async function killParentAndExpectGone(
  parent: ChildProcess,
  processes: readonly ProcessInfo[],
  marker: string | undefined,
  what: string,
  limitMs = GONE_MS,
): Promise<void> {
  // A short-lived helper of OpenCode may have ended since the tree was listed: only what still
  // runs right before the kill counts. OpenCode itself, the first PID, must be among them.
  const running = processes.filter((entry) => isAlive(entry.pid));
  expect(running[0]?.pid).toBe(processes[0]?.pid);
  parent.kill('SIGKILL');
  const { took, left } = await goneAfter(running);
  console.log(
    `${process.platform}: ${what}: ${String(running.length)} processes gone ` +
      `${took === undefined ? `not within ${String(GIVE_UP_MS)} ms` : `after ${String(took)} ms`}`,
  );
  if (left.length > 0) {
    throw new Error(
      `${what}: ${String(left.length)} of ${String(running.length)} processes still run ` +
        `${String(GIVE_UP_MS)} ms after the parent was killed:\n${describeProcesses(left)}`,
    );
  }
  expect(took).toBeLessThanOrEqual(limitMs);
  if (marker !== undefined) expect(await processesWith(marker)).toEqual([]);
}

/** An instance manager as host.ts builds it, with the real check and spawn. */
function managerFor(sandbox: Sandbox, configured = binary): InstanceManager {
  const env = cliEnvironment(sandbox);
  const manager = new InstanceManager({
    isTrusted: () => true,
    check: (signal) => checkBinary({ configured, envPath: env.PATH, env, signal }),
    spawn: (checked, signal) =>
      spawnInstance({ ...spawnOptions(sandbox, sandbox.work, checked), signal }),
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });
  managers.add(manager);
  return manager;
}

/** A Windows `.cmd` shim of the binary, as npm installs one, in `dir`. */
function writeShim(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const shim = join(dir, 'opencode.cmd');
  writeFileSync(shim, `@ECHO off\r\n"${binary}" %*\r\n`);
  return shim;
}

describe(`OpenCode ${version} on ${process.platform}-${process.arch}`, () => {
  it('SPEC-INST-03: spawns and is ready; /api/info names the version', async () => {
    const { sandbox } = await prepare();
    const instance = await start(spawnOptions(sandbox));
    expect(new URL(instance.url).hostname).toBe('127.0.0.1');
    expect(instance.version).toBe(version);
    expect((await fetch(`${instance.url}/api/info`)).status).toBe(401);
    expect((await api(instance, 'GET', '/api/info')).status).toBe(200);
  });

  it('SPEC-CFG-04 (#391): the combined client instructions under a storage path with spaces and non-ASCII characters reach the model request', async () => {
    const { mock, sandbox } = await prepare();
    const storage = join(sandbox.root, 'Workspace StÃ¶rage â æ¥æ¬èª â');
    const writer = new InstructionsWriter({
      path: join(storage, 'instructions', 'combined.md'),
      compute: () =>
        Promise.resolve(
          combinedText([{ level: 'user', state: 'enabled', text: 'MARK-LIFECYCLE' }]),
        ),
      log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
      failed: (detail) => {
        throw new Error(detail);
      },
    });
    expect((await writer.writeNow()).ok).toBe(true);
    const built = configContent(
      { instructions: writer.path, todo: true },
      userContentOf(undefined),
    );
    if (built.value === undefined) throw new Error('no config layer');
    const options = { ...spawnOptions(sandbox), configContent: built.value };
    // The layer keeps the sandbox's mock provider and model: the guard of the contract tests.
    assertMockOnly(sandbox, { ...options.env, OPENCODE_CONFIG_CONTENT: built.value });
    const instance = await start(options);
    const created = await api(instance, 'POST', '/api/session', {
      location: { directory: sandbox.work },
    });
    expect(created.status).toBe(200);
    const id = (created.body as { data: { id: string } }).data.id;
    expect(
      (await api(instance, 'POST', `/api/session/${id}/prompt`, { text: 'HELLO' })).status,
    ).toBe(200);
    const request = await eventually('the mock got the prompt', () =>
      mock.turns().find(fromUser('HELLO')),
    );
    expect(request.text).toContain(`Instructions from: ${writer.path}`);
    expect(request.text).toContain('MARK-LIFECYCLE');
  });

  it('SPEC-INST-05: the lease: runs while stdin stays open, ends on stdin EOF alone, without a signal', async () => {
    const { sandbox } = await prepare();
    // A grace this long means no SIGTERM, no SIGKILL and no taskkill during the test.
    const instance = await start({ ...spawnOptions(sandbox), graceMs: 60_000 });
    await sleep(3_000);
    expect(instance.pid !== undefined && isAlive(instance.pid)).toBe(true);
    const started = Date.now();
    expect(await instance.stop()).toEqual({ code: 0, signal: null });
    console.log(
      `${process.platform}: stdin EOF ended OpenCode after ${String(Date.now() - started)} ms`,
    );
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  describe('SPEC-INST-05 AC-1: SIGKILL of the parent ends OpenCode and its children', () => {
    it('with no child process', async () => {
      const { sandbox } = await prepare();
      const started = await startParent(spawnOptions(sandbox));
      const processes = await tree(started.pid);
      await killParentAndExpectGone(started.parent, processes, undefined, 'no child');
    });

    it('with one child process (a running shell tool)', async () => {
      const { mock, sandbox } = await prepare();
      const started = await startParent(spawnOptions(sandbox));
      const shell = sleeper();
      await runShell(started, mock, sandbox.work, shell, 1);
      const processes = await tree(started.pid);
      await killParentAndExpectGone(started.parent, processes, shell.marker, 'one child');
    });

    it.each([
      ['3 child processes', 3],
      ['30 child processes', 30],
    ])('with %s of one shell tool', async (what, count) => {
      const { mock, sandbox } = await prepare();
      const started = await startParent(spawnOptions(sandbox));
      const shell = spawner(sandbox, count);
      await runShell(started, mock, sandbox.work, shell, count);
      const processes = await tree(started.pid);
      expect(processes.length).toBeGreaterThan(count);
      await killParentAndExpectGone(started.parent, processes, shell.marker, what);
    });

    it('in a workspace path with spaces and non-ASCII characters', async () => {
      const { mock, sandbox } = await prepare();
      const work = join(sandbox.root, 'Mein Projekt â GrÃ¶Ãe æ¥æ¬èª â');
      mkdirSync(work);
      const started = await startParent(spawnOptions(sandbox, work));
      const shell = sleeper();
      await runShell(started, mock, work, shell, 1);
      const processes = await tree(started.pid);
      await killParentAndExpectGone(started.parent, processes, shell.marker, 'odd path');
    });
  });

  describe('SPEC-INST-05 (#426): local MCP servers end with the instance', () => {
    /**
     * A sandbox whose user config has `count` local MCP servers of the fixture in `mode`, all with
     * one marker in their command line.
     */
    async function withServers(count: number, mode: string) {
      const prepared = await prepare();
      const marker = newMarker();
      if (count > 0) {
        const servers: Record<string, unknown> = {};
        for (let n = 1; n <= count; n += 1) servers[`mcp${String(n)}`] = localServer(mode, marker);
        addToUserConfig(prepared.sandbox, servers);
      }
      return { ...prepared, marker };
    }

    /** The first read of the location starts the servers: waits until `count` run and are connected. */
    async function startServers(
      instance: { url: string; authorization: string },
      directory: string,
      marker: string,
      count: number,
    ): Promise<void> {
      const path = `/api/mcp?location[directory]=${encodeURIComponent(directory)}`;
      await api(instance, 'GET', path);
      if (count === 0) {
        await sleep(1_000);
        expect(await processesWith(marker)).toEqual([]);
        return;
      }
      markers.add(marker);
      await eventually(
        `${String(count)} MCP servers run and are connected`,
        async () => {
          const listed = (await api(instance, 'GET', path)).body as {
            data: { status: { status: string } }[];
          };
          const connected = listed.data.filter((entry) => entry.status.status === 'connected');
          return connected.length === count && (await processesWith(marker)).length === count
            ? true
            : undefined;
        },
        30_000,
      );
    }

    // `ok` ends on the EOF of its stdin like a well-behaved MCP server and is gone with OpenCode
    // (SPEC-INST-05 AC-1). `deaf` ignores it, so only an OpenCode that ends its servers itself
    // passes: it does, but late (about 2 s after the parent died, and Stop ends OpenCode with 143 after
    // its grace), so the limits for it are those of what was observed, not the 1 s of AC-1.
    describe.each([['ok'], ['deaf']])('servers in mode %s', (kind) => {
      // SPEC-INST-05 AC-4
      it.each([0, 1, 3])('Stop of the instance with %i MCP servers ends them', async (count) => {
        const { sandbox, marker } = await withServers(count, `${kind}:1`);
        const instance = await start(spawnOptions(sandbox));
        await startServers(instance, sandbox.work, marker, count);
        const processes = await tree(instance.pid ?? 0);
        expect(processes.length).toBeGreaterThanOrEqual(1 + count);
        const started = Date.now();
        const exit = await instance.stop();
        if (kind === 'ok') expect(exit).toEqual({ code: 0, signal: null });
        else
          console.log(
            `${process.platform}: Stop with deaf MCP servers: OpenCode exited with ${JSON.stringify(exit)}`,
          );
        await expectGone(processes, `Stop with ${String(count)} MCP servers`);
        console.log(
          `${process.platform}: Stop with ${String(count)} ${kind} MCP servers: all gone after ${String(Date.now() - started)} ms`,
        );
        expect(await processesWith(marker)).toEqual([]);
      });

      it.each([0, 1, 3])(
        'SIGKILL of the parent with %i MCP servers ends OpenCode and them',
        async (count) => {
          const { sandbox, marker } = await withServers(count, `${kind}:1`);
          const started = await startParent(spawnOptions(sandbox));
          await startServers(started, sandbox.work, marker, count);
          const processes = await tree(started.pid);
          expect(processes.length).toBeGreaterThanOrEqual(1 + count);
          await killParentAndExpectGone(
            started.parent,
            processes,
            count === 0 ? undefined : marker,
            `${String(count)} ${kind} MCP servers`,
            kind === 'ok' ? GONE_MS : 5_000,
          );
        },
      );
    });
  });

  describe('SPEC-INST-08: Stop and Restart through the instance manager', () => {
    it('Stop ends OpenCode and its running shell tool; a use starts a new instance; Restart replaces it', async () => {
      const { mock, sandbox } = await prepare();
      const manager = managerFor(sandbox);

      const first = await manager.start();
      if (!first?.pid) throw new Error('no instance');
      watch(first);
      expect(manager.state).toBe('running');
      const shell = sleeper();
      await runShell(first, mock, sandbox.work, shell, 1);
      const firstTree = await tree(first.pid);
      await manager.stop();
      expect(manager.state).toBe('stopped');
      await expectGone(firstTree, 'Stop');
      expect(await processesWith(shell.marker)).toEqual([]);

      const second = await manager.start();
      if (!second?.pid) throw new Error('no instance');
      watch(second);
      expect(second.pid).not.toBe(first.pid);
      expect((await api(second, 'GET', '/api/info')).status).toBe(200);
      const again = sleeper();
      await runShell(second, mock, sandbox.work, again, 1);
      const secondTree = await tree(second.pid);

      const third = await manager.restart();
      if (!third?.pid) throw new Error('no instance');
      watch(third);
      expect(manager.state).toBe('running');
      expect(third.pid).not.toBe(second.pid);
      await expectGone(secondTree, 'Restart');
      expect(await processesWith(again.marker)).toEqual([]);
      expect((await api(third, 'GET', '/api/info')).status).toBe(200);

      await manager.dispose();
      await expectGone([{ pid: third.pid, ppid: 0, command: 'OpenCode' }], 'dispose');
    });

    it.each([
      ['one instance', 1],
      ['3 instances', 3],
      ['8 instances', 8],
    ])('Stop of %s at once ends every one', async (_what, count) => {
      const { sandbox } = await prepare();
      const running = await Promise.all(
        Array.from({ length: count }, async (_unused, index) => {
          const work = join(sandbox.root, `work-${String(index)}`);
          mkdirSync(work);
          const manager = managerFor({ ...sandbox, work });
          const instance = await manager.start();
          if (!instance?.pid) throw new Error('no instance');
          watch(instance);
          return { manager, processes: await tree(instance.pid) };
        }),
      );
      await Promise.all(running.map(({ manager }) => manager.stop()));
      expect(running.map(({ manager }) => manager.state)).toEqual(running.map(() => 'stopped'));
      const all = running.flatMap(({ processes }) => processes);
      await expectGone(all, 'Stop');
    });
  });

  describe.runIf(WINDOWS)('SPEC-INST-01: a .cmd shim (Windows)', () => {
    // Issue #125: the shim starts through `cmd.exe /d /s /v:off /c "..."`, not `shell: true` plus
    // args. Node emits DEP0190 once per process, at the first such spawn.
    const deprecations: string[] = [];
    const onWarning = (warning: Error & { code?: string }) => {
      if (warning.code === 'DEP0190') deprecations.push(`${warning.code}: ${warning.message}`);
    };
    beforeAll(() => {
      process.on('warning', onWarning);
    });
    afterAll(() => {
      process.off('warning', onWarning);
    });

    it('no DEP0190 warning, and a path full of cmd.exe syntax and spaces works', async () => {
      const { mock, sandbox } = await prepare();
      // Allowed in Windows file names, and syntax to cmd.exe if it were not quoted.
      const dir = join(sandbox.root, "a&b^c!d (e);f,g=h 'i' GrÃ¶Ãe æ¥æ¬èª");
      const shim = writeShim(dir);
      const manager = managerFor(sandbox, shim);
      const instance = await manager.start();
      if (!instance?.pid) throw new Error('no instance');
      expect(manager.checkedBinary).toMatchObject({ path: shim, shell: true, version });
      expect((await api(instance, 'GET', '/api/info')).status).toBe(200);
      const shell = sleeper();
      await runShell(instance, mock, sandbox.work, shell, 1);
      const processes = await tree(instance.pid);
      await manager.stop();
      await expectGone(processes, 'Stop');
      // Give the warning (emitted on the next tick of the spawn) every chance to show.
      await sleep(500);
      expect(deprecations).toEqual([]);
    });

    it('arguments with cmd.exe syntax reach the program unchanged, and nothing runs', async () => {
      const { sandbox } = await prepare();
      const dir = join(sandbox.root, 'args dir & (x)');
      mkdirSync(dir, { recursive: true });
      // A stand-in for OpenCode behind the shim: writes the arguments it got to a file.
      const script = join(dir, 'args.cjs');
      writeFileSync(
        script,
        "require('node:fs').writeFileSync(process.env.ARGS_OUT, JSON.stringify(process.argv.slice(2)));\n",
      );
      const shim = join(dir, 'args.cmd');
      writeFileSync(shim, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`);
      const out = join(dir, 'args.json');
      const args = [
        'a&b',
        'x|y',
        '(z)',
        'a b',
        '^c',
        '',
        '<in >out',
        'p;q,r=s',
        "it's",
        '& echo pwned>marker',
        '| echo pwned>marker',
        '&& echo pwned>marker',
        '^& echo pwned>marker',
      ];
      const launch = launchCommand({ path: shim, shell: true }, args);
      const exit = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(launch.file, launch.args, {
          cwd: dir,
          env: { ...process.env, ARGS_OUT: out },
          stdio: 'ignore',
          windowsHide: true,
          windowsVerbatimArguments: launch.windowsVerbatimArguments,
        });
        child.once('error', reject);
        child.once('exit', resolve);
      });
      expect(exit).toBe(0);
      expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(args);
      // `>marker` would have written a file `marker` (here, or in the folder of the tests).
      expect(existsSync(join(dir, 'marker'))).toBe(false);
      expect(existsSync(join(process.cwd(), 'marker'))).toBe(false);
    });

    it('the login terminal: the command line of terminalLaunch reaches the shim as one string (issue #155)', async () => {
      const { sandbox } = await prepare();
      // Allowed in Windows file names, and syntax to cmd.exe if it were not quoted.
      const dir = join(sandbox.root, "a&b^c!d (e);f,g=h 'i' GrÃ¶Ãe æ¥æ¬èª");
      mkdirSync(dir, { recursive: true });
      // The body of a .cmd is read in the OEM code page: it names only ASCII paths (the shim's own
      // folder, which is the point of the test, is in its file name).
      const plain = join(sandbox.root, 'login-args');
      mkdirSync(plain, { recursive: true });
      const script = join(plain, 'args.cjs');
      writeFileSync(
        script,
        "require('node:fs').writeFileSync(process.env.ARGS_OUT, JSON.stringify(process.argv.slice(2)));\n",
      );
      const shim = join(dir, 'opencode.cmd');
      writeFileSync(shim, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`);
      const cases = [
        [],
        ['auth'],
        ['auth', 'login', '--server', 'http://127.0.0.1:51234'],
        Array.from({ length: 30 }, (_, index) => `--arg${String(index)}`),
      ];
      for (const args of cases) {
        const launch = terminalLaunch({ path: shim, shell: true }, args);
        // Not the shim, and one string: VS Code and node-pty append it to the executable as it is,
        // which is what `windowsVerbatimArguments` does for Node's spawn. (VS Code itself does not
        // run in this job.)
        expect(launch.shellPath).toMatch(/\\System32\\cmd\.exe$/i);
        expect(typeof launch.shellArgs).toBe('string');
        const out = join(plain, `args-${String(args.length)}.json`);
        const exit = await new Promise<number | null>((resolve, reject) => {
          const child = spawn(launch.shellPath, [launch.shellArgs as string], {
            cwd: dir,
            env: { ...process.env, ARGS_OUT: out },
            stdio: 'ignore',
            windowsHide: true,
            windowsVerbatimArguments: true,
          });
          child.once('error', reject);
          child.once('exit', resolve);
        });
        expect(exit, `exit code for ${String(args.length)} arguments`).toBe(0);
        expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(args);
      }
    });

    it('is found on PATH, checked, started, stopped and restarted through cmd.exe', async () => {
      const { mock, sandbox } = await prepare();
      const dir = join(sandbox.root, 'npm global â GrÃ¶Ãe æ¥æ¬èª');
      const shim = writeShim(dir);
      const env = cliEnvironment(sandbox);
      expect(await checkBinary({ configured: '', envPath: dir, env })).toEqual({
        ok: true,
        path: shim,
        shell: true,
        version,
        verdict: 'supported',
      });
      const manager = managerFor(sandbox, shim);
      const instance = await manager.start();
      if (!instance?.pid) throw new Error('no instance');
      expect(manager.checkedBinary?.shell).toBe(true);
      expect((await api(instance, 'GET', '/api/info')).status).toBe(200);
      const shell = sleeper();
      await runShell(instance, mock, sandbox.work, shell, 1);
      // cmd.exe, then OpenCode below it, then the shell tool.
      const processes = await tree(instance.pid);
      const restarted = await manager.restart();
      if (!restarted?.pid) throw new Error('no instance');
      watch(restarted);
      await expectGone(processes, 'Restart');
      expect(await processesWith(shell.marker)).toEqual([]);
      const next = await tree(restarted.pid);
      await manager.stop();
      await expectGone(next, 'Stop');
    });

    it('SPEC-INST-05 AC-1: SIGKILL of the parent ends cmd.exe, OpenCode and its shell tool', async () => {
      const { mock, sandbox } = await prepare();
      const shim = writeShim(join(sandbox.root, 'shim dir Ã¼'));
      const started = await startParent(
        spawnOptions(sandbox, sandbox.work, { path: shim, shell: true }),
      );
      const shell = sleeper();
      await runShell(started, mock, sandbox.work, shell, 1);
      const processes = await tree(started.pid);
      await killParentAndExpectGone(started.parent, processes, shell.marker, '.cmd shim');
    });
  });

  describe('NFR-ENV-02: workspace paths', () => {
    /** A folder below `root` whose full path has exactly `length` characters. */
    function deepFolder(root: string, length: number): string {
      let path = root;
      // Room for the separator and at least one character of the last folder.
      while (path.length + 27 <= length) path = join(path, 'segment-of-24-characters');
      path = join(path, 'x'.repeat(length - path.length - 1));
      expect(path).toHaveLength(length);
      return path;
    }

    async function startsAndStops(sandbox: Sandbox, work: string): Promise<void> {
      mkdirSync(work, { recursive: true });
      const instance = await start(spawnOptions(sandbox, work));
      const created = await api(instance, 'POST', '/api/session', {
        location: { directory: work },
      });
      expect(created.status).toBe(200);
      expect(await instance.stop()).toEqual({ code: 0, signal: null });
    }

    it('starts, opens a session and stops in a path with spaces and non-ASCII characters', async () => {
      const { sandbox } = await prepare();
      await startsAndStops(sandbox, join(sandbox.root, 'Mein Projekt â GrÃ¶Ãe æ¥æ¬èª â'));
    });

    it('starts, opens a session and stops in a path of 240 characters', async () => {
      const { sandbox } = await prepare();
      await startsAndStops(sandbox, deepFolder(sandbox.root, 240));
    });

    // The longest working directory Windows accepts: 258 characters (SPEC-INST-15). Observed on
    // windows-2025 with LongPathsEnabled=1: 258 starts, 259 fails, with or without a trailing
    // backslash counted in.
    it('starts, opens a session and stops in a path of 258 characters (the Windows limit)', async () => {
      const { sandbox } = await prepare();
      await startsAndStops(sandbox, deepFolder(sandbox.root, 258));
    });

    it.skipIf(WINDOWS)(
      'starts, opens a session and stops in a path of 400 characters',
      async () => {
        const { sandbox } = await prepare();
        await startsAndStops(sandbox, deepFolder(sandbox.root, 400));
      },
    );

    // Windows starts no process in a folder past the limit (CreateProcess): the start fails as
    // pathTooLong (not as "spawn â¦ ENOENT", issue #124), without an uncaught error and without a
    // process left (issue #85).
    it.runIf(WINDOWS).each([259, 260, 261, 400])(
      'fails to start as pathTooLong in a path of %i characters (Windows, MAX_PATH)',
      async (length) => {
        const { sandbox } = await prepare();
        const work = deepFolder(sandbox.root, length);
        mkdirSync(work, { recursive: true });
        const error = await start(spawnOptions(sandbox, work)).then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
        expect(error).toBeInstanceOf(StartError);
        const failure = (error as StartError).failure;
        console.log(
          `${process.platform}: a ${String(length)}-character workspace path: ${JSON.stringify(failure)}`,
        );
        expect(failure).toEqual({ kind: 'pathTooLong', length, limit: 258 });
        // The earlier tests ended their instances in afterEach: no OpenCode of this binary runs.
        expect(await processesWith(binary)).toEqual([]);
      },
    );
  });

  describe('SPEC-INST-14 (#430): what a session leaves, and the delete of the data', () => {
    // The project's rules file for agents that OpenCode reads; built, so the guard of the docs-only
    // allow-list (ci-docs-only.test.ts), which is about this repository's own file, does not take it
    // for a reference to it.
    const AGENT_RULES = ['AGENTS', 'md'].join('.');

    /** Every file below `dir` with its bytes (base64), folders with an empty string. */
    function fileTree(dir: string): Record<string, string> {
      const found: Record<string, string> = {};
      const walk = (current: string, prefix: string) => {
        for (const name of readdirSync(current).sort()) {
          const path = join(current, name);
          const key = prefix === '' ? name : `${prefix}/${name}`;
          if (statSync(path).isDirectory()) {
            found[`${key}/`] = '';
            walk(path, key);
          } else found[key] = readFileSync(path).toString('base64');
        }
      };
      if (existsSync(dir)) walk(dir, '');
      return found;
    }

    /**
     * A manager as host.ts builds it, with the database of `storage` (`databasePath`), its folder
     * made at each start as host.ts makes it.
     */
    function managerWithStorage(sandbox: Sandbox, storage: string): InstanceManager {
      const db = databasePath(storage, join(sandbox.root, 'globalStorage'));
      const env = cliEnvironment(sandbox);
      const manager = new InstanceManager({
        isTrusted: () => true,
        check: (signal) => checkBinary({ configured: binary, envPath: env.PATH, env, signal }),
        spawn: (checked, signal) => {
          mkdirSync(dirname(db), { recursive: true });
          return spawnInstance({ ...spawnOptions(sandbox, sandbox.work, checked), db, signal });
        },
        log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      });
      managers.add(manager);
      return manager;
    }

    /** The IDs `GET /api/session` lists. */
    async function sessionIds(instance: { url: string; authorization: string }) {
      const listed = await api(instance, 'GET', '/api/session');
      expect(listed.status).toBe(200);
      return (listed.body as { data: { id: string }[] }).data.map((session) => session.id);
    }

    async function newSession(instance: RunningInstance, directory: string): Promise<string> {
      const created = await api(instance, 'POST', '/api/session', { location: { directory } });
      expect(created.status).toBe(200);
      return (created.body as { data: { id: string } }).data.id;
    }

    // SPEC-INST-14 AC-1
    it('AC-1: a turn with a tool asking permission (answered once, nothing saved), client instructions and the todo tool on: ~/.config/opencode, the opencode.json and the rules file for agents of the project stay byte-identical', async () => {
      const { mock, sandbox } = await prepare();
      const project = {
        'opencode.json': '{\n  "$schema": "https://opencode.ai/config.json"\n}\n',
        [AGENT_RULES]: '# Project rules\r\n\r\nAnswer in a few words. Ünïcode ✓\n',
      };
      for (const [name, text] of Object.entries(project)) {
        writeFileSync(join(sandbox.work, name), text);
      }
      writeFileSync(join(sandbox.work, '.env'), 'TOKEN=lifecycle\n');
      const config = join(sandbox.config, 'opencode');
      const before = fileTree(config);
      expect(Object.keys(before)).toContain('opencode.json');
      const writer = new InstructionsWriter({
        path: join(sandbox.root, 'storage', 'instructions', 'combined.md'),
        compute: () =>
          Promise.resolve(
            combinedText([{ level: 'user', state: 'enabled', text: 'MARK-UNINSTALL' }]),
          ),
        log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
        failed: (detail) => {
          throw new Error(detail);
        },
      });
      expect((await writer.writeNow()).ok).toBe(true);
      const built = configContent(
        { instructions: writer.path, todo: true },
        userContentOf(undefined),
      );
      if (built.value === undefined) throw new Error('no config layer');
      const options = { ...spawnOptions(sandbox), configContent: built.value };
      assertMockOnly(sandbox, { ...options.env, OPENCODE_CONFIG_CONTENT: built.value });
      const instance = await start(options);
      const id = await newSession(instance, sandbox.work);
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser('UNINSTALL'), notAfterTool),
          calls: [
            { name: 'todowrite', args: { todos: [{ content: 'Check', status: 'in_progress' }] } },
            { name: 'read', args: { path: '.env' } },
          ],
        },
        { kind: 'text', when: both(fromUser('UNINSTALL'), afterTool), text: 'Done.' },
      );
      expect(
        (await api(instance, 'POST', `/api/session/${id}/prompt`, { text: 'UNINSTALL' })).status,
      ).toBe(200);
      // Reading `.env` asks (OpenCode's default rules); answered once, never "always".
      const request = await eventually('the read of .env asks', async () => {
        const pending = (await api(instance, 'GET', '/api/permission/request')).body as {
          data: { id: string; sessionID: string }[];
        };
        return pending.data[0];
      });
      expect(
        (
          await api(
            instance,
            'POST',
            `/api/session/${request.sessionID}/permission/${request.id}/reply`,
            { decision: 'once' },
          )
        ).status,
      ).toBe(204);
      const first = await eventually('the mock got the prompt', () =>
        mock.turns().find(fromUser('UNINSTALL')),
      );
      // The extension's layer was in effect: its instructions and the todo tool.
      expect(first.text).toContain('MARK-UNINSTALL');
      expect(first.body.tools?.map((tool) => tool.function.name)).toContain('todowrite');
      await eventually('the turn went on after the tools', () =>
        mock.turns().find(both(fromUser('UNINSTALL'), afterTool)),
      );
      expect(await instance.stop()).toEqual({ code: 0, signal: null });
      expect(fileTree(config)).toEqual(before);
      for (const [name, text] of Object.entries(project)) {
        expect(readFileSync(join(sandbox.work, name), 'utf8')).toBe(text);
      }
    });

    // SPEC-INST-14 AC-3
    it('the delete while the database is in use: the instance stops first, the folders go (a storage path with spaces and non-ASCII characters; a link to a folder outside in the target, a junction on Windows, is removed and not followed), the next start has none of the old sessions', async () => {
      const { sandbox } = await prepare();
      const storage = join(
        sandbox.root,
        'Workspace Störage ✓ 日本語',
        'kingofkalk.vscode-ext-opencode',
      );
      const manager = managerWithStorage(sandbox, storage);
      const first = await manager.start();
      if (!first?.pid) throw new Error('no instance');
      watch(first);
      const old = await newSession(first, sandbox.work);
      mkdirSync(join(storage, 'instructions'), { recursive: true });
      writeFileSync(join(storage, 'instructions', 'workspace.md'), 'workspace level');
      writeFileSync(join(storage, 'instructions', 'combined.md'), 'combined');
      expect(readdirSync(join(storage, 'opencode'))).toContain('opencode.db');
      // A folder outside the storage, linked from inside the target: a junction on Windows (no admin
      // rights needed), a symbolic link elsewhere. Only the link goes.
      const outside = join(sandbox.root, 'outside user data');
      mkdirSync(join(outside, 'sub'), { recursive: true });
      writeFileSync(join(outside, 'precious.txt'), 'must survive');
      writeFileSync(join(outside, 'sub', 'deep.txt'), 'deep');
      symlinkSync(
        outside,
        join(storage, 'opencode', 'linked'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const pid = first.pid;
      let runningAtDelete: boolean | undefined;
      const result = await manager.whileStopped(() => {
        runningAtDelete = isAlive(pid);
        return deleteData(dataTargets(storage, join(sandbox.root, 'globalStorage'), false), {
          protect: [sandbox.work],
        });
      }, 15_000);
      expect(runningAtDelete).toBe(false);
      if (!result.ran) throw new Error(`not run: ${result.reason}`);
      expect(result.value.map(({ outcome }) => outcome.state)).toEqual(['deleted', 'deleted']);
      expect(readdirSync(storage)).toEqual([]);
      expect(readFileSync(join(outside, 'precious.txt'), 'utf8')).toBe('must survive');
      expect(readFileSync(join(outside, 'sub', 'deep.txt'), 'utf8')).toBe('deep');
      const second = await manager.start();
      if (!second?.pid) throw new Error('no instance');
      watch(second);
      expect(second.pid).not.toBe(pid);
      expect(await sessionIds(second)).not.toContain(old);
      expect(existsSync(databasePath(storage, ''))).toBe(true);
    });

    it('3 workspaces: the data of one goes, the other two run on with theirs', async () => {
      const { sandbox } = await prepare();
      const running = await Promise.all(
        [0, 1, 2].map(async (index) => {
          const work = join(sandbox.root, `work-${String(index)}`);
          mkdirSync(work);
          const storage = join(sandbox.root, 'workspaceStorage', `hash${String(index)}`, 'ext');
          const manager = managerWithStorage({ ...sandbox, work }, storage);
          const instance = await manager.start();
          if (!instance?.pid) throw new Error('no instance');
          watch(instance);
          const session = await newSession(instance, work);
          return { manager, instance, storage, session };
        }),
      );
      const [one, two, three] = running as [
        (typeof running)[number],
        (typeof running)[number],
        (typeof running)[number],
      ];
      const result = await two.manager.whileStopped(
        () => deleteData(dataTargets(two.storage, join(sandbox.root, 'globalStorage'), false)),
        15_000,
      );
      if (!result.ran) throw new Error(`not run: ${result.reason}`);
      expect(result.value.map(({ outcome }) => outcome.state)).toEqual(['deleted', 'missing']);
      expect(readdirSync(two.storage)).toEqual([]);
      for (const other of [one, three]) {
        expect(other.manager.state).toBe('running');
        expect(isAlive(other.instance.pid ?? 0)).toBe(true);
        expect(await sessionIds(other.instance)).toContain(other.session);
        expect(existsSync(databasePath(other.storage, ''))).toBe(true);
      }
    });
  });
});
