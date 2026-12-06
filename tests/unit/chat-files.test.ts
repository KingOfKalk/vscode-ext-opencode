// SPEC-CHAT-12, decision 8.1 of issue 172: the host decides which path of model output is a file
// in a workspace folder (chat/files.ts), on a real file system with links, and with the path rules
// of Windows on a stand-in file system.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FileResolver,
  type FileSystem,
  isInside,
  NODE_FILE_SYSTEM,
  resolvedCandidates,
} from '../../src/chat/files';

/** The real file system, counting every path it is asked about. */
function counting(): FileSystem & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    realpath: (p) => {
      asked.push(p);
      return NODE_FILE_SYSTEM.realpath(p);
    },
    isFile: (p) => {
      asked.push(p);
      return NODE_FILE_SYSTEM.isFile(p);
    },
  };
}

describe('which path is a file in a workspace folder (SPEC-CHAT-12)', () => {
  let root: string;
  let work: string;
  let outside: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'oc-files-')));
    work = path.join(root, 'work');
    outside = path.join(root, 'outside');
    mkdirSync(path.join(work, 'src', 'sub'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(path.join(work, 'src', 'app.ts'), 'a\nb\n');
    writeFileSync(path.join(work, 'src', 'sub', 'b.ts'), '');
    writeFileSync(path.join(work, 'src', 'my file.ts'), '');
    writeFileSync(path.join(work, 'src', 'Übersicht 数据.md'), '');
    writeFileSync(path.join(work, '.env'), 'TOKEN=x\n');
    writeFileSync(path.join(outside, 'secret.txt'), 'secret\n');
    // A link out of the workspace, a link to a folder out of it, and a link inside it.
    symlinkSync(path.join(outside, 'secret.txt'), path.join(work, 'leak.txt'));
    symlinkSync(outside, path.join(work, 'outdir'));
    symlinkSync(path.join(work, 'src', 'app.ts'), path.join(work, 'alias.ts'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('finds a file by a relative path, an absolute one and with a place, at its real path', async () => {
    const resolver = new FileResolver({ folders: [work] });
    const real = path.join(work, 'src', 'app.ts');
    expect(await resolver.resolve('src/app.ts')).toEqual({ path: 'src/app.ts', real });
    expect(await resolver.resolve('./src/app.ts:2:1')).toEqual({
      path: './src/app.ts',
      line: 2,
      column: 1,
      real,
    });
    expect(await resolver.resolve(`${real}#L2`)).toMatchObject({ line: 2, real });
    expect(await resolver.resolve('src/sub/../app.ts')).toMatchObject({ real });
    // A link inside the workspace is its target, which is inside too.
    expect(await resolver.resolve('alias.ts')).toMatchObject({ real });
    expect(await resolver.resolve('.env')).toMatchObject({ real: path.join(work, '.env') });
  });

  it('finds names with spaces and Unicode', async () => {
    const resolver = new FileResolver({ folders: [work] });
    expect(await resolver.resolve('src/my file.ts')).toMatchObject({
      real: path.join(work, 'src', 'my file.ts'),
    });
    expect(await resolver.resolve('src/Übersicht 数据.md')).toMatchObject({
      real: path.join(work, 'src', 'Übersicht 数据.md'),
    });
  });

  it('decision 8.1: a missing file, a folder and a file outside the workspace folders are no files', async () => {
    const resolver = new FileResolver({ folders: [work] });
    expect(await resolver.resolve('src/missing.ts')).toBeUndefined();
    expect(await resolver.resolve('src')).toBeUndefined();
    expect(await resolver.resolve('src/sub/')).toBeUndefined();
    expect(await resolver.resolve(path.join(outside, 'secret.txt'))).toBeUndefined();
    // No workspace folder: nothing is a file of it.
    expect(await new FileResolver({ folders: [] }).resolve('src/app.ts')).toBeUndefined();
    expect(
      await new FileResolver({ folders: ['relative/folder'] }).resolve('src/app.ts'),
    ).toBeUndefined();
  });

  it('never looks up ../../etc/passwd, ~/.ssh/id_rsa, a UNC path or a URL', async () => {
    const fs = counting();
    const resolver = new FileResolver({ session: work, folders: [work] }, fs);
    const asked = () => fs.asked.filter((p) => p !== work);
    for (const candidate of [
      '../../etc/passwd',
      `src/${'../'.repeat(30)}etc/passwd`,
      '/etc/passwd',
      '~/.ssh/id_rsa',
      '~root/.ssh/id_rsa',
      '\\\\server\\share\\a.ts',
      '//server/share/a.ts',
      '\\\\?\\C:\\a.ts',
      'https://opencode.ai/a.ts',
      'file:///etc/passwd',
      `../outside/secret.txt`,
    ]) {
      expect(await resolver.resolve(candidate), candidate).toBeUndefined();
    }
    expect(asked()).toEqual([]);
  });

  it('a symbolic link out of the workspace is no file of it, nor a path through a linked folder', async () => {
    const resolver = new FileResolver({ folders: [work] });
    expect(await resolver.resolve('leak.txt')).toBeUndefined();
    expect(await resolver.resolve('outdir/secret.txt')).toBeUndefined();
    expect(await resolver.resolve(path.join(work, 'leak.txt'))).toBeUndefined();
  });

  it('a workspace folder that is a link: its files by either path', async () => {
    const linked = path.join(root, 'linked');
    symlinkSync(work, linked);
    const resolver = new FileResolver({ folders: [linked] });
    const real = path.join(work, 'src', 'app.ts');
    expect(await resolver.resolve('src/app.ts')).toMatchObject({ real });
    expect(await resolver.resolve(path.join(linked, 'src', 'app.ts'))).toMatchObject({ real });
    expect(await resolver.resolve(real)).toMatchObject({ real });
  });

  it('tries the session folder first, then each workspace folder; the file must be in one', async () => {
    const second = path.join(root, 'second');
    mkdirSync(second);
    writeFileSync(path.join(second, 'only.ts'), '');
    writeFileSync(path.join(work, 'src', 'only.ts'), '');
    const session = path.join(work, 'src');
    const resolver = new FileResolver({ session, folders: [work, second] });
    expect(await resolver.resolve('only.ts')).toMatchObject({
      real: path.join(session, 'only.ts'),
    });
    expect(await resolver.resolve('app.ts')).toMatchObject({ real: path.join(session, 'app.ts') });
    // Not in the session folder: the workspace folders, in order.
    expect(await resolver.resolve('sub/b.ts')).toMatchObject({
      real: path.join(session, 'sub', 'b.ts'),
    });
    expect(
      await new FileResolver({ session: outside, folders: [work] }).resolve('secret.txt'),
    ).toBeUndefined();
  });

  it('a file created after the answer is found by the next check', async () => {
    const first = new FileResolver({ folders: [work] });
    expect(await first.resolve('src/later.ts')).toBeUndefined();
    writeFileSync(path.join(work, 'src', 'later.ts'), '');
    // A batch keeps its answers; the next batch (or a click) checks anew.
    expect(await first.resolve('src/later.ts')).toBeUndefined();
    expect(await new FileResolver({ folders: [work] }).resolve('src/later.ts')).toMatchObject({
      real: path.join(work, 'src', 'later.ts'),
    });
  });

  it('checks a batch of 0, 1, 500 and 5,000 candidates, each path once, in order', async () => {
    const fs = counting();
    const resolver = () => new FileResolver({ folders: [work] }, fs);
    expect(await resolvedCandidates([], resolver())).toEqual([]);
    expect(await resolvedCandidates(['src/app.ts:1'], resolver())).toEqual(['src/app.ts:1']);
    const many = Array.from({ length: 500 }, (_, index) =>
      index % 2 === 0 ? `src/app.ts:${String(index + 1)}` : `src/none${String(index)}.ts`,
    );
    fs.asked.length = 0;
    const found = await resolvedCandidates(many, resolver());
    expect(found).toHaveLength(250);
    expect(found[0]).toBe('src/app.ts:1');
    // `src/app.ts` once, each missing file once, the folder once.
    expect(fs.asked.filter((p) => p.endsWith('app.ts'))).toHaveLength(2);
    expect(fs.asked.length).toBeLessThanOrEqual(1 + 2 + 250);
    const huge = Array.from({ length: 5000 }, (_, index) => `src/x${String(index)}.ts`);
    huge[4999] = 'src/sub/b.ts';
    expect(await resolvedCandidates(huge, resolver())).toEqual(['src/sub/b.ts']);
  }, 30_000);
});

describe('the path rules of Windows (SPEC-CHAT-12)', () => {
  const win = path.win32;
  /** A stand-in file system of Windows: a set of files, no links, case-insensitive. */
  const files = new Set(['c:\\work\\src\\app.ts', 'c:\\work\\a b.ts', 'd:\\other\\x.ts']);
  const fs: FileSystem & { asked: string[] } = {
    asked: [],
    realpath: (p) => {
      fs.asked.push(p);
      const key = p.toLowerCase();
      return key === 'c:\\work' || files.has(key)
        ? Promise.resolve(p)
        : Promise.reject(new Error('ENOENT'));
    },
    isFile: (p) => Promise.resolve(files.has(p.toLowerCase())),
  };
  const resolver = () => new FileResolver({ folders: ['C:\\work'] }, fs, win, true);

  it('finds C:\\ paths in a workspace folder, any case, with forward slashes too', async () => {
    expect(await resolver().resolve('C:\\work\\src\\app.ts:3')).toMatchObject({
      line: 3,
      real: 'C:\\work\\src\\app.ts',
    });
    expect(await resolver().resolve('c:/WORK/src/app.ts')).toBeDefined();
    expect(await resolver().resolve('src\\app.ts')).toBeDefined();
    expect(await resolver().resolve('a b.ts')).toBeDefined();
  });

  it('never looks up another drive, an alternate data stream, a drive-relative path or a UNC path', async () => {
    fs.asked.length = 0;
    for (const candidate of [
      'D:\\other\\x.ts',
      'C:\\work\\src\\app.ts:secret',
      'C:\\work\\src\\app.ts:secret:$DATA',
      'C:app.ts',
      '\\\\attacker\\share\\a.ts',
      '\\\\?\\C:\\work\\src\\app.ts',
      '\\\\.\\pipe\\x.ts',
      '..\\..\\Windows\\win.ini',
    ]) {
      expect(await resolver().resolve(candidate), candidate).toBeUndefined();
    }
    expect(fs.asked.filter((p) => p !== 'C:\\work')).toEqual([]);
  });

  it('tells inside from outside by path, not by text', () => {
    expect(isInside(win, 'C:\\work', 'C:\\work\\a.ts')).toBe(true);
    expect(isInside(win, 'C:\\work', 'c:\\WORK\\a.ts')).toBe(true);
    expect(isInside(win, 'C:\\work', 'C:\\work2\\a.ts')).toBe(false);
    expect(isInside(win, 'C:\\work', 'C:\\work')).toBe(false);
    expect(isInside(win, 'C:\\work', 'D:\\work\\a.ts')).toBe(false);
    expect(isInside(path.posix, '/work', '/work/..a.ts')).toBe(true);
    expect(isInside(path.posix, '/work', '/work/../a.ts')).toBe(false);
    expect(isInside(path.posix, '/work', '/workspace/a.ts')).toBe(false);
  });
});
