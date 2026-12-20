// The launcher of OpenCode in the integration run (SPEC-DIST-05, #433): `launcher.mjs` writes it,
// `hold.mjs` runs on macOS and Windows, `guard.ts` reads the environment it dumped.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hold, launch, launchedPid } from '../integration/hold.mjs';
import { instanceEnvironment, withCaseVariants } from '../integration/guard';
import {
  LAUNCHER_VARIABLES,
  launcherEnv,
  launcherKind,
  launcherName,
  nodeScript,
  shScript,
} from '../integration/launcher.mjs';
import { FILES, HOLD_MS } from '../integration/shared.mjs';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'launcher-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true });
});

describe('launcherKind', () => {
  it('is the sh script on Linux and hold.mjs elsewhere', () => {
    expect(launcherKind('linux', undefined)).toBe('sh');
    expect(launcherKind('darwin', undefined)).toBe('node');
    expect(launcherKind('win32', undefined)).toBe('node');
  });

  it('INTEGRATION_LAUNCHER=node asks for hold.mjs on Linux, anything else is an error', () => {
    expect(launcherKind('linux', 'node')).toBe('node');
    expect(launcherKind('linux', 'sh')).toBe('sh');
    expect(launcherKind('darwin', 'sh')).toBe('node');
    expect(() => launcherKind('linux', 'cmd')).toThrow('expected sh or node');
  });

  it('the launcher is a .cmd on Windows only', () => {
    expect(launcherName('win32')).toBe('opencode-held.cmd');
    expect(launcherName('linux')).toBe('opencode-held');
    expect(launcherName('darwin')).toBe('opencode-held');
  });
});

describe('the launcher files', () => {
  it('sh: holds the start for the recorder file, not --version, and execs the binary (#370)', () => {
    const script = shScript({ dir: '/run', binary: "/opt/it's/opencode" });
    expect(script).toContain("real='/opt/it'\\''s/opencode'");
    expect(script).toContain(`state='/run/recorder-'"$(cat '/run/${FILES.phase}')".json`);
    expect(script).toContain('[ "${1:-}" != "--version" ]');
    expect(script).toContain(`-lt ${String(HOLD_MS / 100)}`);
    expect(script.trimEnd().endsWith('exec "$real" "$@"')).toBe(true);
  });

  it('macOS: an sh script that execs node, so the process the extension started runs hold.mjs', () => {
    expect(
      nodeScript({
        platform: 'darwin',
        node: '/usr/local/bin/node',
        hold: '/repo/tests/integration/hold.mjs',
        dir: '/private/tmp/vsi-a',
        binary: '/cache/opencode',
      }),
    ).toBe(
      "#!/bin/sh\nexec '/usr/local/bin/node' '/repo/tests/integration/hold.mjs' '/private/tmp/vsi-a' '/cache/opencode' \"$@\"\n",
    );
  });

  const windowsPaths = {
    node: 'C:\\Program Files\\nodejs\\node.exe',
    hold: 'D:\\a\\r\\tests\\integration\\hold.mjs',
    dir: 'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\vsi-a',
    binary: 'C:\\cache\\opencode.exe',
  };
  const CMD = [
    '@echo off',
    `"%${LAUNCHER_VARIABLES.node}%" "%${LAUNCHER_VARIABLES.hold}%" "%${LAUNCHER_VARIABLES.dir}%" "%${LAUNCHER_VARIABLES.binary}%" %*`,
    'exit /b %ERRORLEVEL%',
    '',
  ];

  it('Windows: a .cmd with CRLF that passes every argument on and the exit code back', () => {
    const cmd = nodeScript({ platform: 'win32', ...windowsPaths });
    expect(cmd.split('\r\n')).toEqual(CMD);
    expect(cmd).not.toMatch(/[^\r]\n/);
    expect(launcherEnv({ platform: 'win32', ...windowsPaths })).toEqual({
      INTEGRATION_HOLD_NODE: windowsPaths.node,
      INTEGRATION_HOLD_SCRIPT: windowsPaths.hold,
      INTEGRATION_HOLD_DIR: windowsPaths.dir,
      INTEGRATION_HOLD_BINARY: windowsPaths.binary,
    });
  });

  // cmd.exe reads a batch file in the OEM code page (#455): the .cmd holds no path, so it stays
  // ASCII and the same whatever the paths are; they go through variables, which keep every
  // character.
  it.each([
    ['a non-ASCII user name', 'C:\\Users\\Jürgen\\AppData\\Local\\Temp\\vsi-ä'],
    ['CJK characters and an emoji', 'C:\\Users\\山田\\AppData\\Local\\Temp\\vsi-😀'],
    ['a very long path', `C:\\${'Verzeichnis-ü\\'.repeat(30)}vsi-a`],
    ['characters cmd.exe interprets outside quotes', 'C:\\a&b\\50%\\c^d (1)!'],
  ])('Windows: %s stays out of the .cmd and goes through unchanged', (_, dir) => {
    const binary = `${dir}\\opencode.exe`;
    const cmd = nodeScript({ platform: 'win32', ...windowsPaths, dir, binary });
    expect(cmd.split('\r\n')).toEqual(CMD);
    expect(cmd).toMatch(/^[\x20-\x7e\r\n]*$/);
    const env = launcherEnv({ platform: 'win32', ...windowsPaths, dir, binary });
    expect(env.INTEGRATION_HOLD_DIR).toBe(dir);
    expect(env.INTEGRATION_HOLD_BINARY).toBe(binary);
  });

  it('macOS and Linux: the script holds the paths, no variables are needed', () => {
    const dir = '/Users/jürgen/tmp/vsi-ä';
    expect(launcherEnv({ platform: 'darwin', ...windowsPaths, dir })).toEqual({});
    expect(nodeScript({ platform: 'darwin', ...windowsPaths, dir })).toContain(`'${dir}'`);
  });

  it.each(['a"b', 'a\nb', 'a\rb', 'a\0b'])(
    'Windows: refuses a path the .cmd cannot quote (%j)',
    (path) => {
      expect(() =>
        nodeScript({ platform: 'win32', node: 'node', hold: 'hold', dir: path, binary: 'b' }),
      ).toThrow('cannot quote');
      expect(() =>
        launcherEnv({ platform: 'win32', node: 'node', hold: 'hold', dir: 'd', binary: path }),
      ).toThrow('cannot quote');
    },
  );
});

describe('launchedPid', () => {
  it('is this process, on Windows the .cmd that started it', () => {
    expect(launchedPid('linux')).toBe(process.pid);
    expect(launchedPid('darwin')).toBe(process.pid);
    expect(launchedPid('win32')).toBe(process.ppid);
  });
});

describe('hold', () => {
  it('returns at once when the recorder state is there', async () => {
    writeFileSync(join(dir, FILES.phase), '2\n');
    writeFileSync(join(dir, FILES.recorder(2)), '{}');
    const start = Date.now();
    expect(await hold(dir, 5000)).toBe(true);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it('waits for it, and ends the hold after the time whatever happens', async () => {
    writeFileSync(join(dir, FILES.phase), '1');
    setTimeout(() => writeFileSync(join(dir, FILES.recorder(1)), '{}'), 300);
    const start = Date.now();
    expect(await hold(dir, 5000)).toBe(true);
    expect(Date.now() - start).toBeGreaterThanOrEqual(250);
    rmSync(join(dir, FILES.recorder(1)));
    expect(await hold(dir, 250)).toBe(false);
  });

  it('is only for the phase that runs: another phase has its own state', async () => {
    writeFileSync(join(dir, FILES.phase), '2');
    writeFileSync(join(dir, FILES.recorder(1)), '{}');
    expect(await hold(dir, 200)).toBe(false);
  });
});

describe('launch', () => {
  /** A stand-in for OpenCode: Node itself, which runs what the arguments say. */
  const real = process.execPath;

  it('--version is not held and writes no environment', async () => {
    // No phase file: a hold would throw.
    const child = spawn(
      process.execPath,
      [join(import.meta.dirname, '../integration/hold.mjs'), dir, real, '--version'],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    let out = '';
    child.stdout.on('data', (data: Buffer) => (out += String(data)));
    const exit = await new Promise<number | null>((resolve) => child.once('exit', resolve));
    expect(exit).toBe(0);
    expect(out.trim()).toBe(process.version);
    expect(existsSync(join(dir, FILES.environ(child.pid ?? 0)))).toBe(false);
  });

  it('writes the environment under its own PID, then runs the binary and returns its exit code', async () => {
    writeFileSync(join(dir, FILES.phase), '1');
    writeFileSync(join(dir, FILES.recorder(1)), '{}');
    process.env.HOLD_TEST_VALUE = 'a=b c';
    try {
      expect(await launch([dir, real, '-e', 'process.exit(7)'])).toBe(7);
    } finally {
      delete process.env.HOLD_TEST_VALUE;
    }
    const dump = JSON.parse(
      readFileSync(join(dir, FILES.environ(launchedPid())), 'utf8'),
    ) as Record<string, string>;
    expect(dump.HOLD_TEST_VALUE).toBe('a=b c');
    expect(dump.PATH).toBe(process.env.PATH);
  });

  it('reports a binary that cannot start, and refuses a call without arguments', async () => {
    writeFileSync(join(dir, FILES.phase), '1');
    writeFileSync(join(dir, FILES.recorder(1)), '{}');
    expect(await launch([dir, join(dir, 'missing'), 'serve'])).toBe(127);
    await expect(launch([])).rejects.toThrow('usage');
  });

  it('as a program: keeps stdin, stdout and the exit code (the lease and the instance URL)', async () => {
    writeFileSync(join(dir, FILES.phase), '1');
    writeFileSync(join(dir, FILES.recorder(1)), '{}');
    const child = spawn(
      process.execPath,
      [
        join(import.meta.dirname, '../integration/hold.mjs'),
        dir,
        process.execPath,
        '-e',
        "process.stdin.on('end', () => { console.log('url'); process.exit(3); }).resume()",
      ],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    );
    let out = '';
    child.stdout.on('data', (data: Buffer) => (out += String(data)));
    const exit = new Promise<number | null>((resolve) => child.once('exit', resolve));
    // The environment is dumped before the binary starts: the lease (stdin) ends the binary.
    child.stdin.end();
    expect(await exit).toBe(3);
    expect(out.trim()).toBe('url');
    expect(existsSync(join(dir, FILES.environ(child.pid ?? 0)))).toBe(true);
  });
});

describe('instanceEnvironment', () => {
  it('reads the dump of the launcher, written under the PID of the instance', () => {
    writeFileSync(join(dir, FILES.environ(42)), JSON.stringify({ A: '1', EMPTY: '', B: 'x=y' }));
    expect(instanceEnvironment(dir, 42, 'darwin')).toEqual({ A: '1', EMPTY: '', B: 'x=y' });
    // The dump wins on Linux, too: that is how hold.mjs is tried there.
    expect(instanceEnvironment(dir, 42, 'linux')).toEqual({ A: '1', EMPTY: '', B: 'x=y' });
  });

  it('Linux without a dump: the process itself', () => {
    expect(instanceEnvironment(dir, process.pid, 'linux').PATH).toBe(process.env.PATH);
  });

  it.runIf(process.platform !== 'linux')('is a clear error where it has no way to know', () => {
    expect(() => instanceEnvironment(dir, 43, 'darwin')).toThrow('no record of the environment');
    expect(() => instanceEnvironment(dir, 43, 'win32')).toThrow('hold.mjs writes it');
  });

  it('Windows: a name is found in either case, the dump keeps its own', () => {
    writeFileSync(
      join(dir, FILES.environ(44)),
      JSON.stringify({ Http_Proxy: 'http://127.0.0.1:2', NO_PROXY: 'a', no_proxy: 'b', Path: 'x' }),
    );
    const env = instanceEnvironment(dir, 44, 'win32');
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:2');
    expect(env.http_proxy).toBe('http://127.0.0.1:2');
    expect(env.Http_Proxy).toBe('http://127.0.0.1:2');
    expect(env.NO_PROXY).toBe('a');
    expect(env.no_proxy).toBe('b');
    expect(env.PATH).toBe('x');
    expect(withCaseVariants({})).toEqual({});
  });

  it('copes with a very large environment', () => {
    const big = Object.fromEntries(
      Array.from({ length: 5000 }, (_, i) => [`V${String(i)}`, 'x'.repeat(100)]),
    );
    writeFileSync(join(dir, FILES.environ(45)), JSON.stringify(big));
    expect(Object.keys(instanceEnvironment(dir, 45, 'darwin'))).toHaveLength(5000);
  });
});
