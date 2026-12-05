// The process tree of the lifecycle and contract tests (tests/contract/processes.ts): on Windows a
// process keeps the PID of its creator as parent after the creator has gone, and a later process
// may get that PID. The tree must not take in such an unrelated, older process (issue #141).
import { describe, expect, it } from 'vitest';
import {
  descendants,
  describeProcesses,
  isChildOf,
  parseCim,
  type ProcessInfo,
} from '../contract/processes';

/** A process of a Windows list, created at `created` (ticks). */
const win = (pid: number, ppid: number, created: number, command = `p${String(pid)}`) => ({
  pid,
  ppid,
  command,
  created: BigInt(created),
});

/** A process of a Linux or macOS list: no creation time. */
const posix = (pid: number, ppid: number): ProcessInfo => ({
  pid,
  ppid,
  command: `p${String(pid)}`,
});

const pids = (list: readonly ProcessInfo[]) => list.map((entry) => entry.pid);

describe('parseCim', () => {
  it('reads no process from empty output', () => {
    expect(parseCim('')).toEqual([]);
    expect(parseCim('  \r\n')).toEqual([]);
  });

  it('reads one process, which ConvertTo-Json writes as an object', () => {
    const one = JSON.stringify({
      ProcessId: 8,
      ParentProcessId: 4,
      Name: 'a.exe',
      CommandLine: 'a.exe --b',
      Created: '134095555844808217',
    });
    expect(parseCim(one)).toEqual([
      { pid: 8, ppid: 4, command: 'a.exe --b', created: 134095555844808217n },
    ]);
  });

  it('reads n processes; the name stands for a missing command line, no time for a missing one', () => {
    const many = JSON.stringify([
      { ProcessId: 0, ParentProcessId: 0, Name: 'System Idle Process', CommandLine: null },
      { ProcessId: 4, ParentProcessId: 0, Name: 'System', CommandLine: null, Created: null },
      {
        ProcessId: 984,
        ParentProcessId: 612,
        Name: 'winlogon.exe',
        CommandLine: null,
        Created: '1',
      },
      { ProcessId: 5712, ParentProcessId: 984, Name: null, CommandLine: null, Created: '2' },
    ]);
    expect(parseCim(many)).toEqual([
      { pid: 0, ppid: 0, command: 'System Idle Process' },
      { pid: 4, ppid: 0, command: 'System' },
      { pid: 984, ppid: 612, command: 'winlogon.exe', created: 1n },
      { pid: 5712, ppid: 984, command: '', created: 2n },
    ]);
  });

  it('keeps the full precision of the ticks, beyond 53 bits', () => {
    const [entry] = parseCim(
      JSON.stringify([
        {
          ProcessId: 1,
          ParentProcessId: 0,
          Name: 'a',
          CommandLine: 'a',
          Created: '9007199254740993',
        },
      ]),
    );
    expect(entry?.created).toBe(9007199254740993n);
  });

  it('reads 1000 processes with long command lines', () => {
    const long = 'x'.repeat(32_000);
    const list = Array.from({ length: 1000 }, (_unused, index) => ({
      ProcessId: index * 4 + 8,
      ParentProcessId: 4,
      Name: 'n.exe',
      CommandLine: long,
      Created: String(1000 + index),
    }));
    const parsed = parseCim(JSON.stringify(list));
    expect(parsed).toHaveLength(1000);
    expect(parsed[999]).toEqual({ pid: 4004, ppid: 4, command: long, created: 1999n });
  });
});

describe('isChildOf', () => {
  it('takes a child created after its parent, or in the same tick', () => {
    expect(isChildOf(win(8, 4, 20), win(4, 0, 10))).toBe(true);
    expect(isChildOf(win(8, 4, 10), win(4, 0, 10))).toBe(true);
  });

  it('refuses an older process that names a reused PID as its parent (issue #141)', () => {
    expect(isChildOf(win(8, 4, 5), win(4, 0, 10))).toBe(false);
  });

  it('refuses a process without a creation time below a Windows parent', () => {
    expect(isChildOf({ pid: 8, ppid: 4, command: '' }, win(4, 0, 10))).toBe(false);
  });

  it('goes by the parent PID alone where the list has no times (Linux, macOS)', () => {
    expect(isChildOf(posix(8, 4), posix(4, 1))).toBe(true);
    expect(isChildOf(posix(8, 5), posix(4, 1))).toBe(false);
    expect(isChildOf(posix(8, 4), 4)).toBe(true);
  });

  it('never takes a process as its own child', () => {
    expect(isChildOf(win(4, 4, 10), win(4, 4, 10))).toBe(false);
  });
});

describe('descendants', () => {
  it('finds none below a process without children, or one not in the list', () => {
    expect(descendants(4, [win(4, 0, 10), win(8, 0, 20)])).toEqual([]);
    expect(descendants(4, [])).toEqual([]);
  });

  it('finds one child', () => {
    expect(pids(descendants(4, [win(4, 0, 10), win(8, 4, 20)]))).toEqual([8]);
  });

  it('finds n descendants, children first, then their children', () => {
    const list = [
      win(4, 0, 10),
      win(12, 8, 40),
      win(8, 4, 20),
      win(16, 4, 30),
      win(20, 12, 50),
      win(24, 99, 60),
    ];
    expect(pids(descendants(4, list))).toEqual([8, 16, 12, 20]);
  });

  it('leaves out an older process below a reused PID and everything below it (issue #141)', () => {
    // OpenCode got the PID 612 of a long gone process that started a system process of the
    // runner (here winlogon.exe, 984) and its children: they are not part of the tree.
    const list = [
      win(984, 612, 100, 'winlogon.exe'),
      win(5712, 984, 110, 'fontdrvhost.exe'),
      win(6956, 984, 120, 'dwm.exe'),
      win(7036, 984, 130, 'LogonUI.exe'),
      win(612, 500, 1000, 'opencode.exe serve'),
      win(700, 612, 1010, 'cmd.exe /c ping'),
      win(704, 700, 1020, 'ping -n 9001 127.0.0.1'),
    ];
    const stale: ProcessInfo[] = [];
    expect(pids(descendants(612, list, stale))).toEqual([700, 704]);
    expect(pids(stale)).toEqual([984]);
  });

  it('takes every process below the PID where the list has no times (Linux, macOS)', () => {
    const list = [posix(1, 0), posix(4, 1), posix(8, 4), posix(12, 8)];
    expect(pids(descendants(4, list))).toEqual([8, 12]);
  });

  it('ends on a cycle of parent PIDs', () => {
    const list = [posix(4, 8), posix(8, 4)];
    expect(pids(descendants(4, list))).toEqual([8]);
  });

  it('finds 1000 children and a chain 1000 deep', () => {
    const wide = [
      win(4, 0, 1),
      ...Array.from({ length: 1000 }, (_unused, index) => win(8 + index * 4, 4, 2 + index)),
    ];
    expect(descendants(4, wide)).toHaveLength(1000);
    const deep = Array.from({ length: 1001 }, (_unused, index) =>
      win(4 + index * 4, index * 4, 1 + index),
    );
    const found = descendants(4, deep);
    expect(found).toHaveLength(1000);
    expect(found.at(-1)?.pid).toBe(4004);
  });
});

describe('describeProcesses', () => {
  it('says none for no process', () => {
    expect(describeProcesses([])).toBe('none');
  });

  it('names one process by PID and command line', () => {
    expect(describeProcesses([win(984, 612, 1, 'winlogon.exe')])).toBe('984 winlogon.exe');
    expect(describeProcesses([{ pid: 8, ppid: 4, command: '' }])).toBe('8 (no command line)');
  });

  it('writes one line per process for n processes', () => {
    expect(describeProcesses([win(8, 4, 1, 'a'), win(12, 4, 2, 'b c')])).toBe('8 a\n12 b c');
  });

  it('cuts a very long command line at 200 characters', () => {
    const [line] = describeProcesses([win(8, 4, 1, 'y'.repeat(10_000))]).split('\n');
    expect(line).toBe(`8 ${'y'.repeat(200)}…`);
  });
});
