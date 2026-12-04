// The lifecycle of the own instance with the released OpenCode binary on Linux, macOS and Windows,
// without VS Code (issue #85): the extension's spawn code (src/instance/process.ts) and instance
// manager (src/instance/manager.ts) start it, keep it on the stdin lease, stop and restart it, and
// a parent process that stands in for the extension host is killed. Afterwards neither OpenCode
// nor anything it started may run (SPEC-INST-03, -05, -08, SPEC-INST-01 `.cmd`, SPEC-INST-15,
// FR-CON-07, NFR-REL-07.1, NFR-ENV-02).
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { checkBinary, type Command } from '../../src/instance/binary';
import { InstanceManager } from '../../src/instance/manager';
import {
  type RunningInstance,
  type SpawnOptions,
  spawnInstance,
  StartError,
} from '../../src/instance/process';
import {
  cleanUp,
  cliEnvironment,
  eventually,
  prepare,
  type Sandbox,
  sleep,
} from '../contract/harness';
import { both, fromUser, type MockLlm, notAfterTool } from '../contract/mock-llm';
import { descendants, isAlive, listProcesses, processesWith } from '../contract/processes';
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

/**
 * Processes a test started or saw and has not yet seen gone, killed in `afterEach` if still
 * alive. A PID leaves the set as soon as it is seen gone: Windows reuses PIDs quickly, and a
 * reused one belongs to an unrelated process.
 */
const seen = new Set<number>();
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
  await Promise.all([...managers].map((manager) => manager.dispose()));
  managers.clear();
  await Promise.all([...instances].map((instance) => instance.stop()));
  instances.clear();
  // A test that failed before it listed the tree leaves the processes of its shell tools.
  const strays =
    markers.size === 0
      ? []
      : (await listProcesses()).filter(
          (entry) =>
            entry.pid !== process.pid &&
            [...markers].some((marker) => entry.command.includes(marker)),
        );
  for (const pid of [...seen, ...strays.map((entry) => entry.pid)]) {
    if (isAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Gone in between.
      }
    }
  }
  seen.clear();
  markers.clear();
  // Windows keeps files of a process open until it has gone: the sandbox goes after them.
  await cleanUp();
});

/** The spawn options the extension builds (host.ts), with the sandbox as workspace storage. */
function spawnOptions(sandbox: Sandbox, work = sandbox.work, command?: Command): SpawnOptions {
  // One database per workspace, as the workspace storage of VS Code.
  const db = join(sandbox.root, 'storage', basename(work), 'opencode', 'opencode.db');
  mkdirSync(dirname(db), { recursive: true });
  return {
    binary: command ?? { path: binary, shell: false },
    cwd: work,
    db,
    env: cliEnvironment(sandbox),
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
  seen.add(pid);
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
    60_000,
  );
}

/** `root` and every process below it, as the machine lists them now. */
async function tree(root: number): Promise<number[]> {
  const pids = [root, ...descendants(root, await listProcesses()).map((entry) => entry.pid)];
  for (const pid of pids) seen.add(pid);
  return pids;
}

/**
 * Polls until none of `pids` is alive; the milliseconds that took, or undefined after `ms`. A PID
 * seen gone leaves `seen` at once, so `afterEach` never kills a reused one.
 */
async function goneAfter(pids: number[], ms = GIVE_UP_MS): Promise<number | undefined> {
  const started = Date.now();
  const left = new Set(pids);
  for (;;) {
    for (const pid of left) {
      if (!isAlive(pid)) {
        left.delete(pid);
        seen.delete(pid);
      }
    }
    if (left.size === 0) return Date.now() - started;
    if (Date.now() - started > ms) return undefined;
    await sleep(20);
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
  seen.add(started.pid);
  return {
    parent,
    pid: started.pid,
    url: started.url,
    authorization: `Basic ${Buffer.from(`opencode:${started.password}`).toString('base64')}`,
  };
}

/**
 * SPEC-INST-05 AC-1: kills the parent and checks that `pids` and every process with `marker` are
 * gone within GONE_MS. Logs the time it took, which the spec names.
 */
async function killParentAndExpectGone(
  parent: ChildProcess,
  pids: number[],
  marker: string | undefined,
  what: string,
): Promise<void> {
  // A short-lived helper of OpenCode may have ended since the tree was listed: only what still
  // runs right before the kill counts. OpenCode itself, the first PID, must be among them.
  const running = pids.filter((pid) => isAlive(pid));
  expect(running[0]).toBe(pids[0]);
  parent.kill('SIGKILL');
  const took = await goneAfter(running);
  console.log(
    `${process.platform}: ${what}: ${String(running.length)} processes gone ` +
      `${took === undefined ? `not within ${String(GIVE_UP_MS)} ms` : `after ${String(took)} ms`}`,
  );
  expect(running.filter((pid) => isAlive(pid))).toEqual([]);
  expect(took).toBeLessThanOrEqual(GONE_MS);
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
      const pids = await tree(started.pid);
      await killParentAndExpectGone(started.parent, pids, undefined, 'no child');
    });

    it('with one child process (a running shell tool)', async () => {
      const { mock, sandbox } = await prepare();
      const started = await startParent(spawnOptions(sandbox));
      const shell = sleeper();
      await runShell(started, mock, sandbox.work, shell, 1);
      const pids = await tree(started.pid);
      await killParentAndExpectGone(started.parent, pids, shell.marker, 'one child');
    });

    it.each([
      ['3 child processes', 3],
      ['30 child processes', 30],
    ])('with %s of one shell tool', async (what, count) => {
      const { mock, sandbox } = await prepare();
      const started = await startParent(spawnOptions(sandbox));
      const shell = spawner(sandbox, count);
      await runShell(started, mock, sandbox.work, shell, count);
      const pids = await tree(started.pid);
      expect(pids.length).toBeGreaterThan(count);
      await killParentAndExpectGone(started.parent, pids, shell.marker, what);
    });

    it('in a workspace path with spaces and non-ASCII characters', async () => {
      const { mock, sandbox } = await prepare();
      const work = join(sandbox.root, 'Mein Projekt – Größe 日本語 ✓');
      mkdirSync(work);
      const started = await startParent(spawnOptions(sandbox, work));
      const shell = sleeper();
      await runShell(started, mock, work, shell, 1);
      const pids = await tree(started.pid);
      await killParentAndExpectGone(started.parent, pids, shell.marker, 'odd path');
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
      expect(await goneAfter(firstTree)).toBeDefined();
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
      expect(await goneAfter(secondTree)).toBeDefined();
      expect(await processesWith(again.marker)).toEqual([]);
      expect((await api(third, 'GET', '/api/info')).status).toBe(200);

      await manager.dispose();
      expect(await goneAfter([third.pid])).toBeDefined();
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
          return { manager, pids: await tree(instance.pid) };
        }),
      );
      await Promise.all(running.map(({ manager }) => manager.stop()));
      expect(running.map(({ manager }) => manager.state)).toEqual(running.map(() => 'stopped'));
      const all = running.flatMap(({ pids }) => pids);
      expect(await goneAfter(all)).toBeDefined();
    });
  });

  describe.runIf(WINDOWS)('SPEC-INST-01: a .cmd shim (Windows)', () => {
    it('is found on PATH, checked, started, stopped and restarted through cmd.exe', async () => {
      const { mock, sandbox } = await prepare();
      const dir = join(sandbox.root, 'npm global – Größe 日本語');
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
      const pids = await tree(instance.pid);
      const restarted = await manager.restart();
      if (!restarted?.pid) throw new Error('no instance');
      watch(restarted);
      expect(await goneAfter(pids)).toBeDefined();
      expect(await processesWith(shell.marker)).toEqual([]);
      const next = await tree(restarted.pid);
      await manager.stop();
      expect(await goneAfter(next)).toBeDefined();
    });

    it('SPEC-INST-05 AC-1: SIGKILL of the parent ends cmd.exe, OpenCode and its shell tool', async () => {
      const { mock, sandbox } = await prepare();
      const shim = writeShim(join(sandbox.root, 'shim dir ü'));
      const started = await startParent(
        spawnOptions(sandbox, sandbox.work, { path: shim, shell: true }),
      );
      const shell = sleeper();
      await runShell(started, mock, sandbox.work, shell, 1);
      const pids = await tree(started.pid);
      await killParentAndExpectGone(started.parent, pids, shell.marker, '.cmd shim');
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
      await startsAndStops(sandbox, join(sandbox.root, 'Mein Projekt – Größe 日本語 ✓'));
    });

    // Just below MAX_PATH (260) of Windows.
    it('starts, opens a session and stops in a path of 240 characters', async () => {
      const { sandbox } = await prepare();
      await startsAndStops(sandbox, deepFolder(sandbox.root, 240));
    });

    it.skipIf(WINDOWS)(
      'starts, opens a session and stops in a path of 400 characters',
      async () => {
        const { sandbox } = await prepare();
        await startsAndStops(sandbox, deepFolder(sandbox.root, 400));
      },
    );

    // Windows starts no process in a folder past MAX_PATH (CreateProcess): the start fails as
    // spawnFailed, without an uncaught error and without a process left (issue #85).
    it.runIf(WINDOWS)(
      'fails to start as spawnFailed in a path of 400 characters (Windows, MAX_PATH)',
      async () => {
        const { sandbox } = await prepare();
        const work = deepFolder(sandbox.root, 400);
        mkdirSync(work, { recursive: true });
        const error = await start(spawnOptions(sandbox, work)).then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
        expect(error).toBeInstanceOf(StartError);
        const failure = (error as StartError).failure;
        console.log(
          `${process.platform}: a 400-character workspace path: ${JSON.stringify(failure)}`,
        );
        expect(failure.kind).toBe('spawnFailed');
        // The earlier tests ended their instances in afterEach: no OpenCode of this binary runs.
        expect(await processesWith(binary)).toEqual([]);
      },
    );
  });
});
