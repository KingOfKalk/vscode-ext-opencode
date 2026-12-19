// VS Code on Windows and macOS (SPEC-DIST-05, SPEC-INST-15, NFR-ENV-02): what the smoke and
// integration runs need to know per system, tested on every system by passing the platform in.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  archiveSuffix,
  extractCommand,
  vscodeCli,
  vscodeExecutable,
} from '../../scripts/vscode.mjs';
import { cleanEnv, makeRunDir, needsXvfb, vscodeFlags } from '../../scripts/vscode-run.mjs';
import { findFiles } from '../smoke/results.mjs';

describe('archiveSuffix', () => {
  it('is a .tar.gz on Linux and a .zip on Windows and macOS', () => {
    expect(archiveSuffix('linux')).toBe('.tar.gz');
    expect(archiveSuffix('win32')).toBe('.zip');
    expect(archiveSuffix('darwin')).toBe('.zip');
  });
});

describe('extractCommand', () => {
  it('Linux: tar, without the folder of the archive', () => {
    expect(extractCommand('linux', '/c/a.tar.gz', '/c/tmp')).toEqual({
      command: 'tar',
      args: ['-xzf', '/c/a.tar.gz', '--strip-components=1', '-C', '/c/tmp'],
    });
  });

  it('macOS: ditto, which keeps the symlinks and permissions of the app', () => {
    expect(extractCommand('darwin', '/c/a.zip', '/c/tmp')).toEqual({
      command: 'ditto',
      args: ['-x', '-k', '/c/a.zip', '/c/tmp'],
    });
  });

  it('Windows: the tar.exe of the system, not the tar of Git for Windows', () => {
    const { command, args } = extractCommand('win32', 'C:\\c\\a.zip', 'C:\\c\\tmp', {
      SystemRoot: 'D:\\Win',
    });
    expect(command.replaceAll('\\', '/')).toMatch(/Win.System32.tar\.exe$/);
    expect(command).toContain('D:');
    expect(args).toEqual(['-xf', 'C:\\c\\a.zip', '-C', 'C:\\c\\tmp']);
  });

  it('Windows without SystemRoot in the environment: C:\\Windows', () => {
    expect(extractCommand('win32', 'a.zip', 'tmp', {}).command).toContain('Windows');
  });
});

describe('where VS Code is', () => {
  it('Linux and Windows: next to resources/', () => {
    expect(vscodeExecutable('/v', 'linux')).toBe(join('/v', 'code'));
    expect(vscodeExecutable('/v', 'win32')).toBe(join('/v', 'Code.exe'));
    expect(vscodeCli('/v', 'linux')).toBe(join('/v', 'resources/app/out/cli.js'));
    expect(vscodeCli('/v', 'win32')).toBe(join('/v', 'resources/app/out/cli.js'));
  });

  it('Windows: a recent build keeps its files in a folder named after the commit', () => {
    const inCommit = join('/v', 'b0a88f1ae0', 'resources/app/out/cli.js');
    expect(
      vscodeCli(
        '/v',
        'win32',
        (file) => file === inCommit,
        () => ['Code.exe', 'appx', 'b0a88f1ae0'],
      ),
    ).toBe(inCommit);
    // The old layout wins when it is there; none at all: the old path, for the error message.
    expect(
      vscodeCli(
        '/v',
        'win32',
        () => true,
        () => ['x'],
      ),
    ).toBe(join('/v', 'resources/app/out/cli.js'));
    expect(
      vscodeCli(
        '/v',
        'win32',
        () => false,
        () => [],
      ),
    ).toBe(join('/v', 'resources/app/out/cli.js'));
    expect(
      vscodeCli(
        '/v',
        'win32',
        () => false,
        () => {
          throw new Error('ENOENT');
        },
      ),
    ).toBe(join('/v', 'resources/app/out/cli.js'));
    // Linux never looks into subfolders.
    expect(
      vscodeCli(
        '/v',
        'linux',
        () => false,
        () => ['b0a88f1ae0'],
      ),
    ).toBe(join('/v', 'resources/app/out/cli.js'));
  });

  it('macOS: inside the app, as Code, or as Electron in an older build', () => {
    const macos = join('/v', 'Visual Studio Code.app/Contents/MacOS');
    expect(vscodeExecutable('/v', 'darwin', () => true)).toBe(join(macos, 'Code'));
    expect(vscodeExecutable('/v', 'darwin', (file) => file.endsWith('Electron'))).toBe(
      join(macos, 'Electron'),
    );
    // Neither is there (yet): the error that follows names the first.
    expect(vscodeExecutable('/v', 'darwin', () => false)).toBe(join(macos, 'Code'));
    expect(vscodeCli('/v', 'darwin')).toBe(
      join('/v', 'Visual Studio Code.app/Contents/Resources/app/out/cli.js'),
    );
  });
});

describe('cleanEnv on Windows', () => {
  it('also sets USERPROFILE, the home of os.homedir(), and keeps the rest', () => {
    expect(
      cleanEnv(
        'C:\\run\\home',
        { Path: 'C:\\x', USERPROFILE: 'C:\\Users\\someone', SystemRoot: 'C:\\W' },
        'win32',
      ),
    ).toEqual({
      Path: 'C:\\x',
      SystemRoot: 'C:\\W',
      USERPROFILE: 'C:\\run\\home',
      HOME: 'C:\\run\\home',
    });
  });

  it('does not set it elsewhere', () => {
    expect(cleanEnv('/run/home', { PATH: '/bin' }, 'linux')).toEqual({
      PATH: '/bin',
      HOME: '/run/home',
    });
  });
});

describe('vscodeFlags', () => {
  it('Linux: what a container needs', () => {
    expect(vscodeFlags('/p', '/e', 'linux')).toEqual([
      '--user-data-dir=/p',
      '--extensions-dir=/e',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--password-store=basic',
    ]);
  });

  it('keeps the window of a run nobody watches from being taken for hidden, off Linux', () => {
    const mac = vscodeFlags('/p', '/e', 'darwin');
    expect(mac).toContain('--disable-backgrounding-occluded-windows');
    expect(mac).toContain('--disable-features=MacWebContentsOcclusion');
    // The GPU of the runner is used on macOS.
    expect(mac).not.toContain('--disable-gpu');
    const win = vscodeFlags('C:\\p', 'C:\\e', 'win32');
    expect(win).toContain('--disable-features=CalculateNativeWinOcclusion');
    expect(win).toContain('--disable-gpu');
    expect(win).not.toContain('--disable-features=MacWebContentsOcclusion');
  });

  it('macOS only: the GitHub Authentication extension is off (it reads the keychain at startup)', () => {
    const off = '--disable-extension=vscode.github-authentication';
    expect(vscodeFlags('/p', '/e', 'darwin')).toContain(off);
    expect(vscodeFlags('/p', '/e', 'linux')).not.toContain(off);
    expect(vscodeFlags('C:\\p', 'C:\\e', 'win32')).not.toContain(off);
  });
});

describe('needsXvfb', () => {
  it('is for Linux only', () => {
    expect([needsXvfb('linux'), needsXvfb('darwin'), needsXvfb('win32')]).toEqual([
      true,
      false,
      false,
    ]);
  });
});

describe('makeRunDir', () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('makes a new directory below /tmp (Linux, macOS), resolved, with the prefix', () => {
    if (process.platform === 'win32') return;
    const dir = makeRunDir('vsx-test-');
    made.push(dir);
    expect(dir).toBe(realpathSync.native(dir));
    expect(dir.startsWith(realpathSync.native('/tmp'))).toBe(true);
    expect(dir).toContain('vsx-test-');
    expect(makeRunDir('vsx-test-')).not.toBe(dir);
  });
});

describe('findFiles', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'find-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true });
  });
  const write = (file: string) => {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), '');
  };

  it('finds nothing in a missing or an empty folder', () => {
    expect(findFiles(join(root, 'none'), '**/a.log')).toEqual([]);
    expect(findFiles(root, '**/a.log')).toEqual([]);
  });

  it('matches * within one segment and ** across any number of them, files only', () => {
    write('a.log');
    write('x/a.log');
    write('x/y/a.log');
    write('x/y/b.log');
    write('x/y/a.log.old');
    mkdirSync(join(root, 'z/a.log'), { recursive: true });
    expect(findFiles(root, '**/a.log')).toEqual(['a.log', 'x/a.log', 'x/y/a.log']);
    expect(findFiles(root, '*/*/a.log')).toEqual(['x/y/a.log']);
    expect(findFiles(root, 'x/*/*.log')).toEqual(['x/y/a.log', 'x/y/b.log']);
    expect(findFiles(root, 'x/y/a.log')).toEqual(['x/y/a.log']);
  });

  it('skips an entry that cannot be read (a dangling link) and keeps the others', () => {
    write('x/a.log');
    symlinkSync(join(root, 'gone'), join(root, 'x', 'b.log'));
    expect(findFiles(root, 'x/*.log')).toEqual(['x/a.log']);
  });

  it('takes other characters of the pattern literally', () => {
    write('a+b.log');
    write('aab.log');
    expect(findFiles(root, 'a+b.log')).toEqual(['a+b.log']);
  });

  it('finds many files, sorted', () => {
    for (let i = 0; i < 1000; i++) write(`d/${String(i).padStart(4, '0')}/OpenCode.log`);
    const found = findFiles(root, '**/OpenCode.log');
    expect(found).toHaveLength(1000);
    expect(found[0]).toBe('d/0000/OpenCode.log');
    expect(found.at(-1)).toBe('d/0999/OpenCode.log');
  });
});
