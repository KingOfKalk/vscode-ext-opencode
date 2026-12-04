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

async function fromCim(): Promise<ProcessInfo[]> {
  const script =
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ' +
    'Get-CimInstance Win32_Process | ' +
    'Select-Object ProcessId, ParentProcessId, Name, CommandLine | ConvertTo-Json -Compress';
  const { stdout } = await run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { maxBuffer: 64 * 1024 * 1024, windowsHide: true },
  );
  const parsed = JSON.parse(stdout) as
    | {
        ProcessId: number;
        ParentProcessId: number;
        Name: string | null;
        CommandLine: string | null;
      }[]
    | {
        ProcessId: number;
        ParentProcessId: number;
        Name: string | null;
        CommandLine: string | null;
      };
  return (Array.isArray(parsed) ? parsed : [parsed]).map((entry) => ({
    pid: entry.ProcessId,
    ppid: entry.ParentProcessId,
    // A process of another user has no command line for us; its name is enough to tell it apart.
    command: entry.CommandLine ?? entry.Name ?? '',
  }));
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

/** The processes below `pid` in `list`, children first, then their children. */
export function descendants(pid: number, list: readonly ProcessInfo[]): ProcessInfo[] {
  const found: ProcessInfo[] = [];
  let level = [pid];
  const seen = new Set(level);
  while (level.length > 0) {
    const next = list.filter((entry) => level.includes(entry.ppid) && !seen.has(entry.pid));
    for (const entry of next) seen.add(entry.pid);
    found.push(...next);
    level = next.map((entry) => entry.pid);
  }
  return found;
}

/** Live processes whose command line contains `marker`, without the one that asks. */
export async function processesWith(marker: string): Promise<ProcessInfo[]> {
  return (await listProcesses()).filter(
    (entry) => entry.command.includes(marker) && entry.pid !== process.pid,
  );
}
