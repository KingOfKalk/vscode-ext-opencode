// The processes of this machine, for the tests that check that OpenCode and what it started are
// gone (SPEC-INST-05): `/proc` on Linux (the test container has no `ps`), `ps` on macOS and
// PowerShell `Get-CimInstance Win32_Process` on Windows. Zombies count as gone: an orphan in a
// container without an init process may stay one.
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface ProcessInfo {
  pid: number;
  ppid: number;
  /** The command line, arguments separated by spaces. */
  command: string;
  /**
   * Windows: when the process was created, in 100 ns ticks (FILETIME), if Windows tells. Windows
   * keeps the PID of the creator as `ppid` after the creator has gone, and gives that PID to a new
   * process soon: only a process created after its parent is its child (issue #141). Linux and
   * macOS hand an orphan to another live process, so `ppid` always names the real parent there.
   */
  created?: bigint;
}

/** Every live process. Slow on Windows (PowerShell starts, about 1 s): poll with `isAlive`. */
export async function listProcesses(
  platform: NodeJS.Platform = process.platform,
): Promise<ProcessInfo[]> {
  if (platform === 'linux') return fromProc();
  if (platform === 'win32') return fromCim();
  return fromPs();
}

function fromProc(): ProcessInfo[] {
  const found: ProcessInfo[] = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (fields[0] === 'Z') continue;
      const command = readFileSync(`/proc/${entry}/cmdline`, 'utf8').replaceAll('\0', ' ').trim();
      found.push({ pid: Number(entry), ppid: Number(fields[1]), command });
    } catch {
      // Gone in between.
    }
  }
  return found;
}

async function fromPs(): Promise<ProcessInfo[]> {
  // -ww: the whole command line, however wide; ps would cut it at the terminal width.
  const { stdout } = await run('ps', ['-ww', '-A', '-o', 'pid=,ppid=,stat=,command='], {
    maxBuffer: 64 * 1024 * 1024,
  });
  const found: ProcessInfo[] = [];
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match || match[3]?.startsWith('Z')) continue;
    found.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[4] ?? '' });
  }
  return found;
}

/** The PowerShell script of `fromCim`: one JSON array (or one object) of the processes. */
export const CIM_SCRIPT =
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ' +
  'Get-CimInstance Win32_Process | ' +
  'Select-Object ProcessId, ParentProcessId, Name, CommandLine, ' +
  // As a string: the ticks need more than the 53 bits of a JSON number.
  "@{ n = 'Created'; e = { if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc().ToString() } } } | " +
  'ConvertTo-Json -Compress';

interface CimProcess {
  ProcessId: number;
  ParentProcessId: number;
  Name: string | null;
  CommandLine: string | null;
  Created?: string | null;
}

/** The output of CIM_SCRIPT as ProcessInfo: ConvertTo-Json writes a single process as an object. */
export function parseCim(stdout: string): ProcessInfo[] {
  if (stdout.trim() === '') return [];
  const parsed = JSON.parse(stdout) as CimProcess[] | CimProcess;
  return (Array.isArray(parsed) ? parsed : [parsed]).map((entry) => ({
    pid: entry.ProcessId,
    ppid: entry.ParentProcessId,
    // A process of another user has no command line for us; its name is enough to tell it apart.
    command: entry.CommandLine ?? entry.Name ?? '',
    ...(entry.Created ? { created: BigInt(entry.Created) } : {}),
  }));
}

async function fromCim(): Promise<ProcessInfo[]> {
  const { stdout } = await run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', CIM_SCRIPT],
    { maxBuffer: 64 * 1024 * 1024, windowsHide: true },
  );
  return parseCim(stdout);
}

/** Whether the process exists and is no zombie. Fast on every platform. */
export function isAlive(pid: number, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Whether `child` names `parent` as its parent and really is its child: on Windows (both with a
 * creation time) only if it was created after `parent`; an older one was started by an earlier
 * process with the same PID (issue #141).
 */
export function isChildOf(child: ProcessInfo, parent: ProcessInfo | number): boolean {
  if (typeof parent === 'number') return child.ppid === parent;
  if (child.ppid !== parent.pid || child.pid === parent.pid) return false;
  if (parent.created === undefined) return true;
  return child.created !== undefined && child.created >= parent.created;
}

/**
 * The processes below `pid` in `list`, children first, then their children. A process that names
 * a PID of the tree as its parent but is older than that process is not in the tree (issue #141):
 * it goes to `stale`, if given.
 */
export function descendants(
  pid: number,
  list: readonly ProcessInfo[],
  stale?: ProcessInfo[],
): ProcessInfo[] {
  const byPid = new Map(list.map((entry) => [entry.pid, entry]));
  const children = new Map<number, ProcessInfo[]>();
  for (const entry of list) {
    const siblings = children.get(entry.ppid);
    if (siblings) siblings.push(entry);
    else children.set(entry.ppid, [entry]);
  }
  const found: ProcessInfo[] = [];
  let level: (ProcessInfo | number)[] = [byPid.get(pid) ?? pid];
  const seen = new Set([pid]);
  while (level.length > 0) {
    const next: ProcessInfo[] = [];
    for (const parent of level) {
      const parentPid = typeof parent === 'number' ? parent : parent.pid;
      for (const entry of children.get(parentPid) ?? []) {
        if (seen.has(entry.pid)) continue;
        if (isChildOf(entry, parent)) {
          seen.add(entry.pid);
          next.push(entry);
        } else {
          stale?.push(entry);
        }
      }
    }
    found.push(...next);
    level = next;
  }
  return found;
}

/** One line per process for a test message: PID and command line, cut at 200 characters. */
export function describeProcesses(list: readonly ProcessInfo[]): string {
  if (list.length === 0) return 'none';
  return list
    .map((entry) => {
      const command =
        entry.command.length > 200 ? `${entry.command.slice(0, 200)}…` : entry.command;
      return `${String(entry.pid)} ${command || '(no command line)'}`;
    })
    .join('\n');
}

/** Live processes whose command line contains `marker`, without the one that asks. */
export async function processesWith(marker: string): Promise<ProcessInfo[]> {
  return (await listProcesses()).filter(
    (entry) => entry.command.includes(marker) && entry.pid !== process.pid,
  );
}
