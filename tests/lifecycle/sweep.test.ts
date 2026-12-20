// The Windows sweep of the Smoke and Integration runners (#455, NFR-ENV-02) with real processes
// and the real PowerShell: `sweepProcesses` of scripts/vscode-run.mjs finds the processes of a run
// by their command line (the run directory) and what they started, ends them, and leaves every
// other process alone. The unit tests (tests/unit/vscode-run.test.ts) cover the logic with a made
// up process list; this is the control on the system itself. Off Windows the sweep does nothing.
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, describe, expect, it } from 'vitest';
import {
  killVerified,
  listProcesses,
  type ProcessEntry,
  runProcesses,
  sweepProcesses,
} from '../../scripts/vscode-run.mjs';

const WINDOWS = process.platform === 'win32';
/** Runs until it is ended. */
const IDLE = 'setInterval(() => {}, 1000)';
/** Starts an idle child (no marker in its command line), then idles. */
const PARENT = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(IDLE)}], { stdio: 'ignore', windowsHide: true }); ${IDLE}`;

const started: ChildProcess[] = [];
const dirs: string[] = [];

/** A new directory with a non-ASCII name: the command lines must come back as they are. */
function runDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sweep-Jürgen-山田-'));
  dirs.push(dir);
  return dir;
}

function start(script: string, ...args: string[]): ChildProcess {
  const child = spawn(process.execPath, ['-e', script, ...args], {
    stdio: 'ignore',
    windowsHide: true,
  });
  started.push(child);
  return child;
}

/** Whether the process is there (a reused PID aside: the test runs for seconds). */
function alive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterAll(() => {
  for (const child of started) child.kill();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe.runIf(WINDOWS)('sweepProcesses on Windows (#455)', () => {
  it('0 processes: a run directory nobody names ends nothing', () => {
    expect(sweepProcesses([runDir()])).toEqual({ ended: [], left: [] });
  });

  it('1 and n: ends the processes that name the run, and their children, by command line', async () => {
    const dir = runDir();
    const other = runDir();
    const parent = start(PARENT, join(dir, 'profile'));
    // A command line of 20,000 characters, the run directory at its end.
    const long = start(IDLE, 'x'.repeat(20_000), join(dir, 'workspace'));
    const stranger = start(IDLE, join(other, 'profile'));
    // The parent's child names no directory: it is found as its child. (Windows may add a
    // conhost.exe below each, found the same way.)
    const childOf = (list: ReturnType<typeof runProcesses>) =>
      list.find(({ parent: of, name }) => of === parent.pid && name === 'node.exe');
    let found: ReturnType<typeof runProcesses> = [];
    for (let i = 0; i < 60 && childOf(found) === undefined; i++) {
      await sleep(250);
      found = runProcesses(listProcesses(), [dir]);
    }
    const pids = found.map(({ pid }) => pid);
    expect(pids).toEqual(expect.arrayContaining([parent.pid, long.pid]));
    expect(childOf(found)?.command).not.toContain('sweep-');
    expect(pids).not.toContain(stranger.pid);

    const { ended, left } = sweepProcesses([dir]);
    expect(left).toEqual([]);
    expect(ended.map(({ pid }) => pid)).toEqual(expect.arrayContaining(pids));
    for (let i = 0; i < 20 && pids.some(alive); i++) await sleep(250);
    expect(pids.filter(alive)).toEqual([]);
    expect(runProcesses(listProcesses(), [dir])).toEqual([]);
    // Another run's process stays (with the conhost.exe Windows may give it).
    expect(alive(stranger.pid)).toBe(true);
    const others = runProcesses(listProcesses(), [other]);
    expect(others.map(({ pid }) => pid)).toContain(stranger.pid);
    expect(others.filter(({ name }) => name === 'node.exe')).toHaveLength(1);
  });

  // #466: the guard against a reused PID. A target whose creation time is not that of the process
  // that has its PID now is another process: it stays. With its own creation time it ends.
  it('killVerified leaves a process whose creation time does not match, and ends it when it does', async () => {
    const idle = start(IDLE, join(runDir(), 'profile'));
    let entry: ProcessEntry | undefined;
    for (let i = 0; i < 60 && entry === undefined; i++) {
      entry = listProcesses().find(({ pid }) => pid === idle.pid);
      if (entry === undefined) await sleep(250);
    }
    if (entry === undefined) throw new Error('the idle process is not in the process list');
    expect(entry.created).toMatch(/^\d+$/);
    const created = BigInt(entry.created);
    // Created a tick earlier, or a second later: the PID of another process.
    killVerified([{ ...entry, created: String(created - 1n) }]);
    killVerified([{ ...entry, created: String(created + 10_000_000n) }]);
    await sleep(1000);
    expect(alive(idle.pid)).toBe(true);
    killVerified([entry]);
    for (let i = 0; i < 20 && alive(idle.pid); i++) await sleep(250);
    expect(alive(idle.pid)).toBe(false);
  });
});

describe.skipIf(WINDOWS)('sweepProcesses off Windows', () => {
  it('ends nothing: the runners end process groups there', () => {
    const child = start(IDLE, join(runDir(), 'profile'));
    expect(sweepProcesses([dirs.at(-1) ?? ''])).toEqual({ ended: [], left: [] });
    expect(alive(child.pid)).toBe(true);
  });
});
