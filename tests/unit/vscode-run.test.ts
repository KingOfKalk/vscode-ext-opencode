import type { ChildProcess } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcessEntry } from '../../scripts/vscode-run.mjs';
import {
  cleanEnv,
  describeProcesses,
  killGroup,
  killVerified,
  parseProcessList,
  run,
  runProcesses,
  startXvfb,
  sweepProcesses,
} from '../../scripts/vscode-run.mjs';

describe('cleanEnv', () => {
  it('sets HOME and drops what would change how VS Code starts', () => {
    expect(
      cleanEnv('/tmp/home', {
        HOME: '/home/someone',
        PATH: '/usr/bin',
        VSCODE_IPC_HOOK_CLI: 'a',
        ELECTRON_RUN_AS_NODE: '1',
        NODE_OPTIONS: '--inspect',
        XDG_CONFIG_HOME: '/home/someone/.config',
        WAYLAND_DISPLAY: 'wayland-0',
        MY_VSCODE_X: 'stays',
      }),
    ).toEqual({ HOME: '/tmp/home', PATH: '/usr/bin', MY_VSCODE_X: 'stays' });
  });
});

describe('run', () => {
  it('throws with the exit code', () => {
    expect(() => {
      run('sh', ['-c', 'exit 3']);
    }).toThrow('sh -c exit 3 failed (exit 3)');
  });

  it('throws if the command cannot be started', () => {
    expect(() => {
      run('/no/such/command', []);
    }).toThrow('ENOENT');
  });

  it('ends a command that takes too long', () => {
    expect(() => {
      run('sleep', ['30'], { timeoutMs: 200 });
    }).toThrow('sleep 30 did not finish within 0.2 s');
  });
});

describe('startXvfb', () => {
  let dir: string;
  let children: ChildProcess[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'xvfb-'));
    children = [];
  });

  afterEach(() => {
    for (const { pid } of children) killGroup(pid);
    rmSync(dir, { recursive: true });
  });

  /** Starts a shell script in place of Xvfb. */
  function startFake(script: string): Promise<string> {
    const file = join(dir, 'Xvfb');
    writeFileSync(file, `#!/bin/sh\n${script}\n`);
    chmodSync(file, 0o755);
    return startXvfb({
      onSpawn: (child) => children.push(child),
      env: { PATH: `${dir}:${process.env.PATH ?? ''}` },
      timeoutMs: 1000,
    });
  }

  it('returns the display', async () => {
    await expect(startFake('printf 4 >&3; sleep 0.1; echo 2 >&3; exec sleep 30')).resolves.toBe(
      ':42',
    );
  });

  it('fails if Xvfb ends, with its errors', async () => {
    await expect(startFake('echo no display >&2; exit 1')).rejects.toThrow(
      /^Xvfb ended \(exit 1\): /,
    );
  });

  it('fails if Xvfb does not answer in time', async () => {
    await expect(startFake('exec sleep 30')).rejects.toThrow('Xvfb was not ready within 1 s');
  });

  it('names the script that installs Xvfb', async () => {
    await expect(
      startXvfb({ onSpawn: (child) => children.push(child), env: { PATH: dir } }),
    ).rejects.toThrow('run scripts/install-system-deps.sh');
  });
});

describe('killGroup', () => {
  it('ignores a group that is gone', () => {
    expect(() => {
      killGroup(undefined);
      killGroup(2 ** 22 + 1);
    }).not.toThrow();
  });
});

// Windows: the processes of a run, by command line instead of PID (#455).
describe('runProcesses', () => {
  const RUN = 'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\vsi-aB3';
  const SELF = 9;
  let next = 100;
  /** A process created at `created` (FILETIME ticks), with a command line. */
  function proc(command: string, parent = 1, created = 1000, name = 'x.exe'): ProcessEntry {
    next += 1;
    return { pid: next, parent, name, created: String(created), command };
  }

  it('finds none in an empty list, in a list without the run, and without markers', () => {
    expect(runProcesses([], [RUN], SELF)).toEqual([]);
    // Another run's directory: same prefix, another random part.
    const others = [
      proc('C:\\Windows\\explorer.exe'),
      proc(`Code.exe --user-data-dir=${RUN.slice(0, -3)}Zz9\\profile`),
    ];
    expect(runProcesses(others, [RUN], SELF)).toEqual([]);
    expect(runProcesses(others, [], SELF)).toEqual([]);
  });

  it('finds one by its command line, whatever the case and the slashes', () => {
    const code = proc(
      `"C:\\vscode\\Code.exe" --user-data-dir=${RUN.toLowerCase().replaceAll('\\', '/')}/profile`,
    );
    expect(runProcesses([proc('svchost.exe -k netsvcs'), code], [RUN], SELF)).toEqual([code]);
  });

  it('finds n: the matches and everything they started, at any depth, but never itself', () => {
    const code = proc(`Code.exe --user-data-dir=${RUN}\\profile`, 1, 1000, 'Code.exe');
    const cmd = proc(
      `cmd.exe /d /s /c ""${RUN}\\opencode-held.cmd" serve"`,
      code.pid,
      1100,
      'cmd.exe',
    );
    const node = proc('node.exe hold.mjs', cmd.pid, 1200, 'node.exe');
    // OpenCode names neither directory: it counts as the grandchild of the launcher.
    const opencode = proc('opencode.exe serve --port 0', node.pid, 1300, 'opencode.exe');
    const tool = proc('bash.exe -c sleep', opencode.pid, 1400, 'bash.exe');
    const self = { ...proc(`powershell.exe ${RUN}`, code.pid, 1500), pid: SELF };
    const list = [proc('explorer.exe'), tool, opencode, node, cmd, code, self];
    expect(runProcesses(list, [RUN], SELF)).toEqual([tool, opencode, node, cmd, code]);
  });

  it('finds a helper that outlived Code.exe by its own command line', () => {
    const helper = proc(`Code.exe --type=utility --user-data-dir=${RUN}\\profile`, 4242, 1100);
    expect(runProcesses([helper], [RUN], SELF)).toEqual([helper]);
  });

  it('leaves an older process whose parent PID now belongs to a process of the run', () => {
    const code = proc(`Code.exe --user-data-dir=${RUN}\\profile`, 1, 5000, 'Code.exe');
    // Started at 1000 by a process that ended; Windows gave its PID to Code.exe at 5000.
    const stranger = proc('C:\\Windows\\notepad.exe', code.pid, 1000, 'notepad.exe');
    const unknownTime = { ...proc('svc.exe', code.pid), created: '' };
    const child = proc('Code.exe --type=renderer', code.pid, 5001, 'Code.exe');
    expect(runProcesses([stranger, unknownTime, child, code], [RUN], SELF)).toEqual([child, code]);
  });

  it('finds the marker in a very long command line', () => {
    const long = proc(`node.exe ${'--flag=value '.repeat(2_500)}${RUN}\\x`);
    expect(long.command.length).toBeGreaterThan(32_000);
    expect(runProcesses([long], [RUN], SELF)).toEqual([long]);
  });

  it.each(['', 'C:\\', '/', 'vsi-aB3', 'C:'])(
    'refuses the marker %j, which would match too much',
    (marker) => {
      expect(() => runProcesses([], [marker], SELF)).toThrow('no directory of a run');
    },
  );
});

describe('parseProcessList', () => {
  it('reads no output as no process, and an array with or without a BOM', () => {
    expect(parseProcessList('')).toEqual([]);
    expect(parseProcessList('[]\r\n')).toEqual([]);
    const one = '[{"pid":4,"parent":0,"name":"System","created":"","command":null}]';
    const entry = { pid: 4, parent: 0, name: 'System', created: '', command: '' };
    expect(parseProcessList(one)).toEqual([entry]);
    expect(parseProcessList(`\uFEFF${one}`)).toEqual([entry]);
  });

  it('keeps non-ASCII command lines and reads many entries', () => {
    const many = Array.from({ length: 1_000 }, (_, i) => ({
      pid: i + 1,
      parent: 0,
      name: 'Code.exe',
      created: String(1000 + i),
      command: `C:\\Users\\Jürgen\\山田\\vsi-${String(i)}`,
    }));
    const parsed = parseProcessList(JSON.stringify(many));
    expect(parsed).toHaveLength(1_000);
    expect(parsed[999]?.command).toBe('C:\\Users\\Jürgen\\山田\\vsi-999');
  });

  it('refuses what is no list', () => {
    expect(() => parseProcessList('{"pid":1}')).toThrow('no array');
  });
});

describe('sweepProcesses', () => {
  const RUN = 'C:\\Temp\\vsi-x';
  const entry = (pid: number, created = '10'): ProcessEntry => ({
    pid,
    parent: 1,
    name: pid === 3 ? 'node.exe' : 'Code.exe',
    created,
    command: `Code.exe ${RUN}`,
  });

  /** A system whose processes end when killed, unless they are in `stubborn`. */
  function system(processes: ProcessEntry[], stubborn: number[] = []) {
    let alive = [...processes];
    const kills: number[][] = [];
    return {
      kills,
      list: () => alive,
      kill: (targets: readonly ProcessEntry[]) => {
        kills.push(targets.map(({ pid }) => pid));
        alive = alive.filter(({ pid }) => stubborn.includes(pid));
      },
      wait: () => undefined,
    };
  }

  it('does nothing off Windows or without markers', () => {
    const fake = system([entry(2)]);
    const list = vi.fn(fake.list);
    expect(sweepProcesses([RUN], { platform: 'linux', ...fake, list })).toEqual({
      ended: [],
      left: [],
    });
    expect(sweepProcesses([], { platform: 'win32', ...fake, list })).toEqual({
      ended: [],
      left: [],
    });
    expect(list).not.toHaveBeenCalled();
  });

  it('0, 1 and n processes: ends them once and checks that they are gone', () => {
    const none = system([]);
    expect(sweepProcesses([RUN], { platform: 'win32', ...none })).toEqual({ ended: [], left: [] });
    expect(none.kills).toEqual([]);
    const one = system([entry(2)]);
    expect(sweepProcesses([RUN], { platform: 'win32', ...one }).ended).toEqual([entry(2)]);
    expect(one.kills).toEqual([[2]]);
    const many = Array.from({ length: 30 }, (_, i) => entry(i + 2));
    const n = system(many);
    expect(sweepProcesses([RUN], { platform: 'win32', ...n })).toEqual({ ended: many, left: [] });
    expect(n.kills).toHaveLength(1);
  });

  it('tries again for what still runs, and reports what never ended, each once', () => {
    const fake = system([entry(2), entry(3)], [3]);
    const result = sweepProcesses([RUN], { platform: 'win32', ...fake, rounds: 3 });
    expect(fake.kills).toEqual([[2, 3], [3], [3]]);
    expect(result.ended).toEqual([entry(2), entry(3)]);
    expect(result.left).toEqual([entry(3)]);
    expect(describeProcesses(result.ended)).toBe('Code.exe, node.exe');
  });

  it('killVerified starts nothing for no process or one without a creation time', () => {
    expect(() => {
      killVerified([]);
      killVerified([entry(2, '')]);
    }).not.toThrow();
  });
});

describe('describeProcesses', () => {
  const named = (name: string): ProcessEntry => ({
    pid: 1,
    parent: 0,
    name,
    created: '',
    command: '',
  });

  it('names 0, 1 and n processes by name and count', () => {
    expect(describeProcesses([])).toBe('');
    expect(describeProcesses([named('opencode.exe')])).toBe('opencode.exe');
    expect(
      describeProcesses([
        named('Code.exe'),
        named('node.exe'),
        named('Code.exe'),
        named('Code.exe'),
        named(''),
      ]),
    ).toBe('Code.exe (3), node.exe, ?');
  });
});
