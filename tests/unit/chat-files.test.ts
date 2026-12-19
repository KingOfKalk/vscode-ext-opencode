// SPEC-CHAT-12, decision 8.1 of issue 172: the host decides which path of model output is a file
// in a workspace folder (chat/files.ts), on a real file system with links, and with the path rules
// of Windows on a stand-in file system. The check walks a path one segment at a time and follows a
// link only to a target in the workspace: it never touches anything outside.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type CheckedPath,
  type FileKind,
  FileResolver,
  type FileSystem,
  ignoreCheckPaths,
  inGitFolder,
  isDeviceName,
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
    lstat: (p) => {
      asked.push(p);
      return NODE_FILE_SYSTEM.lstat(p);
    },
    readlink: (p) => {
      asked.push(p);
      return NODE_FILE_SYSTEM.readlink(p);
    },
  };
}

describe('which path is a file in a workspace folder (SPEC-CHAT-12)', () => {
  let root: string;
  let work: string;
  let outside: string;
  /** The paths the counting file system was asked about that are not in the workspace folder. */
  const notInside = (asked: readonly string[]) =>
    asked.filter((p) => p !== work && !isInside(path, work, p));

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'oc-files-')));
    work = path.join(root, 'work');
    outside = path.join(root, 'outside');
    mkdirSync(path.join(work, 'src', 'sub'), { recursive: true });
    mkdirSync(path.join(work, 'docs'));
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

  it('finds a file by a relative path, an absolute one and with a place, at its path in the folder', async () => {
    const resolver = new FileResolver({ folders: [work] });
    const file = path.join(work, 'src', 'app.ts');
    expect(await resolver.resolve('src/app.ts')).toEqual({ path: 'src/app.ts', file });
    expect(await resolver.resolve('./src/app.ts:2:1')).toEqual({
      path: './src/app.ts',
      line: 2,
      column: 1,
      file,
    });
    expect(await resolver.resolve(`${file}#L2`)).toMatchObject({ line: 2, file });
    expect(await resolver.resolve('src/sub/../app.ts')).toMatchObject({ file });
    // A link inside the workspace is a file; it opens by its own path.
    expect(await resolver.resolve('alias.ts')).toMatchObject({ file: path.join(work, 'alias.ts') });
    expect(await resolver.resolve('.env')).toMatchObject({ file: path.join(work, '.env') });
  });

  it('finds names with spaces and Unicode', async () => {
    const resolver = new FileResolver({ folders: [work] });
    expect(await resolver.resolve('src/my file.ts')).toMatchObject({
      file: path.join(work, 'src', 'my file.ts'),
    });
    expect(await resolver.resolve('src/Übersicht 数据.md')).toMatchObject({
      file: path.join(work, 'src', 'Übersicht 数据.md'),
    });
  });

  // SPEC-CHAT-12 AC-2
  it('decision 8.1: a missing file, a folder and a file outside the workspace folders are no files', async () => {
    const resolver = new FileResolver({ folders: [work] });
    expect(await resolver.resolve('src/missing.ts')).toBeUndefined();
    expect(await resolver.resolve('src')).toBeUndefined();
    expect(await resolver.resolve('src/sub/')).toBeUndefined();
    expect(await resolver.resolve('src/app.ts/x.ts')).toBeUndefined();
    expect(await resolver.resolve(path.join(outside, 'secret.txt'))).toBeUndefined();
    // No workspace folder: nothing is a file of it.
    expect(await new FileResolver({ folders: [] }).resolve('src/app.ts')).toBeUndefined();
    expect(
      await new FileResolver({ folders: ['relative/folder'] }).resolve('src/app.ts'),
    ).toBeUndefined();
  });

  // SPEC-CHAT-12 AC-3
  it('never looks up ../../etc/passwd, ~/.ssh/id_rsa, a UNC path or a URL', async () => {
    const fs = counting();
    const resolver = new FileResolver({ session: work, folders: [work] }, fs);
    for (const candidate of [
      '../../etc/passwd',
      `src/${'../'.repeat(30)}etc/passwd`,
      '/etc/passwd',
      '~/.ssh/id_rsa',
      '~root/.ssh/id_rsa',
      '\\\\server\\share\\a.ts',
      '//server/share/a.ts',
      '\\\\?\\C:\\a.ts',
      '\\??\\C:\\a.ts',
      'https://opencode.ai/a.ts',
      'file:///etc/passwd',
      `../outside/secret.txt`,
    ]) {
      expect(await resolver.resolve(candidate), candidate).toBeUndefined();
    }
    expect(fs.asked.filter((p) => p !== work)).toEqual([]);
  });

  it('a link out of the workspace is no file, and its target is never touched', async () => {
    const fs = counting();
    const resolver = new FileResolver({ folders: [work] }, fs);
    expect(await resolver.resolve('leak.txt')).toBeUndefined();
    expect(await resolver.resolve('outdir/secret.txt')).toBeUndefined();
    expect(await resolver.resolve(path.join(work, 'leak.txt'))).toBeUndefined();
    expect(fs.asked).toContain(path.join(work, 'leak.txt'));
    expect(notInside(fs.asked)).toEqual([]);
  });

  // SPEC-CHAT-12 AC-6
  it('point 1: a link to a network share is no file, and no network path is ever touched', async () => {
    symlinkSync('//attacker/share/x.md', path.join(work, 'docs', 'x.md'));
    symlinkSync('//attacker/share', path.join(work, 'share'));
    const fs = counting();
    const resolver = new FileResolver({ folders: [work] }, fs);
    expect(await resolver.resolve('docs/x.md')).toBeUndefined();
    expect(await resolver.resolve('share/x.md')).toBeUndefined();
    expect(fs.asked.some((p) => p.includes('attacker'))).toBe(false);
    expect(notInside(fs.asked)).toEqual([]);
  });

  it('point 1: a link out and back in is no file, the way out is not taken', async () => {
    symlinkSync(path.join(work, 'src', 'app.ts'), path.join(outside, 'back.ts'));
    symlinkSync(path.join(outside, 'back.ts'), path.join(work, 'bounce.ts'));
    symlinkSync(path.join('..', '..', 'outside', 'back.ts'), path.join(work, 'src', 'relative.ts'));
    const fs = counting();
    const resolver = new FileResolver({ folders: [work] }, fs);
    expect(await resolver.resolve('bounce.ts')).toBeUndefined();
    expect(await resolver.resolve('src/relative.ts')).toBeUndefined();
    expect(notInside(fs.asked)).toEqual([]);
  });

  it('point 1: a chain of links inside the workspace is followed; a loop of links is no file', async () => {
    symlinkSync('alias.ts', path.join(work, 'one.ts'));
    symlinkSync(path.join(work, 'one.ts'), path.join(work, 'docs', 'two.ts'));
    symlinkSync(path.join('..', 'src'), path.join(work, 'docs', 'code'));
    symlinkSync('loop-b.ts', path.join(work, 'loop-a.ts'));
    symlinkSync('loop-a.ts', path.join(work, 'loop-b.ts'));
    const fs = counting();
    const resolver = new FileResolver({ folders: [work] }, fs);
    expect(await resolver.resolve('docs/two.ts')).toMatchObject({
      file: path.join(work, 'docs', 'two.ts'),
    });
    // Through a linked folder in the workspace.
    expect(await resolver.resolve('docs/code/sub/b.ts')).toMatchObject({
      file: path.join(work, 'docs', 'code', 'sub', 'b.ts'),
    });
    expect(await resolver.resolve('loop-a.ts')).toBeUndefined();
    expect(notInside(fs.asked)).toEqual([]);
  });

  it('point 3: a workspace folder that is a link opens its files by the folder as VS Code shows it', async () => {
    const linked = path.join(root, 'linked');
    symlinkSync(work, linked);
    const resolver = new FileResolver({ folders: [linked] });
    const file = path.join(linked, 'src', 'app.ts');
    expect(await resolver.resolve('src/app.ts')).toMatchObject({ file });
    expect(await resolver.resolve(file)).toMatchObject({ file });
    // The real path, as the model may write it, opens in the workspace folder too: no second tab.
    expect(await resolver.resolve(path.join(work, 'src', 'app.ts'))).toMatchObject({ file });
  });

  it('tries the session folder first, then each workspace folder; the file must be in one', async () => {
    const second = path.join(root, 'second');
    mkdirSync(second);
    writeFileSync(path.join(second, 'only.ts'), '');
    writeFileSync(path.join(work, 'src', 'only.ts'), '');
    const session = path.join(work, 'src');
    const resolver = new FileResolver({ session, folders: [work, second] });
    expect(await resolver.resolve('only.ts')).toMatchObject({
      file: path.join(session, 'only.ts'),
    });
    expect(await resolver.resolve('app.ts')).toMatchObject({ file: path.join(session, 'app.ts') });
    // Not in the session folder: the workspace folders, in order.
    expect(await resolver.resolve('sub/b.ts')).toMatchObject({
      file: path.join(session, 'sub', 'b.ts'),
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
      file: path.join(work, 'src', 'later.ts'),
    });
  });

  it('checks a batch of 0, 1, 500 and 5,000 candidates, each path and each folder once, in order', async () => {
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
    // The folder once, `src` once, `src/app.ts` once, each missing file once.
    expect(fs.asked.filter((p) => p.endsWith('app.ts'))).toHaveLength(1);
    expect(fs.asked.filter((p) => p === path.join(work, 'src'))).toHaveLength(1);
    expect(fs.asked.length).toBeLessThanOrEqual(1 + 1 + 1 + 250);
    const huge = Array.from({ length: 5000 }, (_, index) => `src/x${String(index)}.ts`);
    huge[4999] = 'src/sub/b.ts';
    expect(await resolvedCandidates(huge, resolver())).toEqual(['src/sub/b.ts']);
  }, 30_000);

  describe('check: the files and folders of Send to OpenCode (SPEC-CHAT-09, #168)', () => {
    it('checks a file or a folder by its absolute path, a workspace folder itself as a folder', async () => {
      const resolver = new FileResolver({ folders: [work] });
      const file = path.join(work, 'src', 'my file.ts');
      expect(await resolver.check(file, 'file')).toBe(file);
      expect(await resolver.check(path.join(work, 'src'), 'folder')).toBe(path.join(work, 'src'));
      expect(await resolver.check(work, 'folder')).toBe(work);
      expect(await resolver.check(path.join(work, '.env'), 'file')).toBe(path.join(work, '.env'));
      expect(await resolver.check(path.join(work, 'src', 'Übersicht 数据.md'), 'file')).toBe(
        path.join(work, 'src', 'Übersicht 数据.md'),
      );
    });

    it('refuses the wrong kind, a missing path, a relative one and a workspace folder as a file', async () => {
      const resolver = new FileResolver({ folders: [work] });
      expect(await resolver.check(path.join(work, 'src'), 'file')).toBeUndefined();
      expect(await resolver.check(path.join(work, 'src', 'app.ts'), 'folder')).toBeUndefined();
      expect(await resolver.check(path.join(work, 'none.ts'), 'file')).toBeUndefined();
      expect(await resolver.check('src/app.ts', 'file')).toBeUndefined();
      expect(await resolver.check(work, 'file')).toBeUndefined();
    });

    it('reads no line from the path: a name with a colon and digits is that name', async () => {
      writeFileSync(path.join(work, 'src', 'a.ts:3'), '');
      const resolver = new FileResolver({ folders: [work] });
      expect(await resolver.check(path.join(work, 'src', 'a.ts:3'), 'file')).toBe(
        path.join(work, 'src', 'a.ts:3'),
      );
    });

    it('refuses a link out of the workspace, to a file or a folder, without touching its target', async () => {
      const fs = counting();
      const resolver = new FileResolver({ folders: [work] }, fs);
      expect(await resolver.check(path.join(work, 'leak.txt'), 'file')).toBeUndefined();
      expect(await resolver.check(path.join(work, 'outdir'), 'folder')).toBeUndefined();
      expect(await resolver.check(path.join(work, 'outdir', 'secret.txt'), 'file')).toBeUndefined();
      expect(await resolver.check(path.join(outside, 'secret.txt'), 'file')).toBeUndefined();
      expect(notInside(fs.asked)).toEqual([]);
    });

    it('checks in a multi-root workspace, in each folder', async () => {
      const resolver = new FileResolver({ folders: [work, outside] });
      expect(await resolver.check(path.join(outside, 'secret.txt'), 'file')).toBe(
        path.join(outside, 'secret.txt'),
      );
      expect(await resolver.check(outside, 'folder')).toBe(outside);
    });
  });

  it('locate names where the links on the way lead (#169): a file, a folder, a link in a link', async () => {
    mkdirSync(path.join(work, '.git'));
    writeFileSync(path.join(work, '.git', 'config'), '[remote]\n');
    symlinkSync(path.join(work, '.env'), path.join(work, 'notes.txt'));
    symlinkSync(path.join(work, '.git'), path.join(work, 'cfg'));
    symlinkSync(path.join(work, 'cfg'), path.join(work, 'cfg2'));
    const resolver = new FileResolver({ folders: [work] });
    expect(await resolver.locate(path.join(work, 'notes.txt'), 'file')).toEqual({
      path: path.join(work, 'notes.txt'),
      relative: 'notes.txt',
      target: path.join(work, '.env'),
      targetRelative: '.env',
    });
    expect(await resolver.locate(path.join(work, 'cfg', 'config'), 'file')).toEqual({
      path: path.join(work, 'cfg', 'config'),
      relative: 'cfg/config',
      target: path.join(work, '.git', 'config'),
      targetRelative: '.git/config',
    });
    expect(await resolver.locate(path.join(work, 'cfg2'), 'folder')).toMatchObject({
      relative: 'cfg2',
      targetRelative: '.git',
    });
    // Without a link the target is the path; the workspace folder itself is ''.
    expect(await resolver.locate(path.join(work, 'src', 'app.ts'), 'file')).toEqual({
      path: path.join(work, 'src', 'app.ts'),
      relative: 'src/app.ts',
      target: path.join(work, 'src', 'app.ts'),
      targetRelative: 'src/app.ts',
    });
    expect(await resolver.locate(work, 'folder')).toEqual({
      path: work,
      relative: '',
      target: work,
      targetRelative: '',
    });
    // A link out of the workspace is still no file.
    expect(await resolver.locate(path.join(work, 'leak.txt'), 'file')).toBeUndefined();
    expect(await resolver.check(path.join(work, 'cfg', 'config'), 'file')).toBe(
      path.join(work, 'cfg', 'config'),
    );
  });

  it('ignoreCheckPaths: the paths of what locate found that have no link above them (#169)', async () => {
    mkdirSync(path.join(work, 'real'));
    writeFileSync(path.join(work, 'real', 'a.ts'), '');
    symlinkSync(path.join(work, 'real'), path.join(work, 'lnk'));
    symlinkSync(path.join(work, '.env'), path.join(work, 'notes.txt'));
    const resolver = new FileResolver({ folders: [work] });
    const asked = async (written: string) =>
      ignoreCheckPaths((await resolver.locate(written, 'file')) as CheckedPath);
    // No link: the path.
    expect(await asked(path.join(work, 'src', 'app.ts'))).toEqual([
      path.join(work, 'src', 'app.ts'),
    ]);
    // The last segment is a link: its target and the link itself.
    expect(await asked(path.join(work, 'notes.txt'))).toEqual([
      path.join(work, '.env'),
      path.join(work, 'notes.txt'),
    ]);
    // Beyond a link (`git check-ignore` fails for it): the target only.
    expect(await asked(path.join(work, 'lnk', 'a.ts'))).toEqual([path.join(work, 'real', 'a.ts')]);
  });

  it('locate in a workspace folder that is a link: the target by the folder as VS Code shows it', async () => {
    const linked = path.join(root, 'linked');
    symlinkSync(work, linked);
    symlinkSync(path.join(work, '.env'), path.join(work, 'notes.txt'));
    const resolver = new FileResolver({ folders: [linked] });
    expect(await resolver.locate(path.join(linked, 'notes.txt'), 'file')).toEqual({
      path: path.join(linked, 'notes.txt'),
      relative: 'notes.txt',
      target: path.join(linked, '.env'),
      targetRelative: '.env',
    });
  });

  it('inGitFolder: a .git segment in any case, with trailing dots or spaces; not .gitignore', () => {
    expect(inGitFolder('.git')).toBe(true);
    expect(inGitFolder('.git/config')).toBe(true);
    expect(inGitFolder('a/.GIT/HEAD')).toBe(true);
    expect(inGitFolder('.git./config')).toBe(true);
    expect(inGitFolder('.git /config')).toBe(true);
    expect(inGitFolder('a\\.git\\config')).toBe(true);
    expect(inGitFolder('.gitignore')).toBe(false);
    expect(inGitFolder('.github/ci.yml')).toBe(false);
    expect(inGitFolder('git/config')).toBe(false);
    expect(inGitFolder('')).toBe(false);
  });

  describe('inGitDirectory: a Git directory under another name (#242)', () => {
    /** A folder Git takes for a Git directory: HEAD, objects/ and refs/, and a config. */
    const gitDirectory = (...parts: string[]) => {
      const folder = path.join(work, ...parts);
      mkdirSync(path.join(folder, 'objects', 'ab'), { recursive: true });
      mkdirSync(path.join(folder, 'refs', 'heads'), { recursive: true });
      writeFileSync(path.join(folder, 'HEAD'), 'ref: refs/heads/main\n');
      writeFileSync(path.join(folder, 'config'), '[remote "origin"]\n');
      writeFileSync(path.join(folder, 'objects', 'ab', 'cd'), '');
      return folder;
    };
    const inGit = async (resolver: FileResolver, written: string, what: 'file' | 'folder') => {
      const found = await resolver.locate(written, what);
      expect(found).toBeDefined();
      return resolver.inGitDirectory(found as CheckedPath, what);
    };

    it('.bare, x.git and a repository in .repo: their files and folders, at any depth, are in one', async () => {
      const bare = gitDirectory('.bare');
      const named = gitDirectory('x.git');
      const repo = gitDirectory('.repo', 'projects', 'a.git');
      const resolver = new FileResolver({ folders: [work] });
      for (const folder of [bare, named, repo]) {
        expect(await inGit(resolver, path.join(folder, 'config'), 'file')).toBe(true);
        expect(await inGit(resolver, path.join(folder, 'objects', 'ab', 'cd'), 'file')).toBe(true);
        expect(await inGit(resolver, folder, 'folder')).toBe(true);
        expect(await inGit(resolver, path.join(folder, 'refs'), 'folder')).toBe(true);
      }
      // Next to one, and above it: not in one.
      expect(await inGit(resolver, path.join(work, 'src', 'app.ts'), 'file')).toBe(false);
      expect(await inGit(resolver, path.join(work, '.repo'), 'folder')).toBe(false);
      expect(await inGit(resolver, work, 'folder')).toBe(false);
    });

    it('a folder with only two of HEAD, objects/ and refs/: not one', async () => {
      const resolver = new FileResolver({ folders: [work] });
      for (const missing of ['HEAD', 'objects', 'refs']) {
        const folder = gitDirectory(`no-${missing}`);
        rmSync(path.join(folder, missing), { recursive: true });
        expect(await inGit(resolver, path.join(folder, 'config'), 'file')).toBe(false);
      }
    });

    it('a link to a file in one: judged by the target; a workspace folder that is one: all of it', async () => {
      const bare = gitDirectory('.bare');
      symlinkSync(path.join(bare, 'config'), path.join(work, 'settings.ini'));
      const resolver = new FileResolver({ folders: [work] });
      expect(await inGit(resolver, path.join(work, 'settings.ini'), 'file')).toBe(true);
      const whole = new FileResolver({ folders: [bare] });
      expect(await inGit(whole, path.join(bare, 'config'), 'file')).toBe(true);
    });

    it("a linked work tree's administrative folder (HEAD and commondir, no objects): one (security review 1, R2a)", async () => {
      const admin = path.join(work, '.wt', 'feature');
      mkdirSync(admin, { recursive: true });
      writeFileSync(path.join(admin, 'HEAD'), 'ref: refs/heads/feature\n');
      writeFileSync(path.join(admin, 'commondir'), '../..\n');
      writeFileSync(path.join(admin, 'gitdir'), '/elsewhere/.git\n');
      const resolver = new FileResolver({ folders: [work] });
      expect(await inGit(resolver, path.join(admin, 'gitdir'), 'file')).toBe(true);
      // HEAD alone, or commondir alone: not one.
      rmSync(path.join(admin, 'commondir'));
      expect(
        await inGit(new FileResolver({ folders: [work] }), path.join(admin, 'gitdir'), 'file'),
      ).toBe(false);
    });

    it('nested workspace folders: the folders above the inner one are checked too (security review 1, R2b)', async () => {
      const bare = gitDirectory('x.git');
      const inner = path.join(bare, 'sub');
      mkdirSync(inner);
      writeFileSync(path.join(inner, 'a.txt'), '');
      // The inner folder first: the resolver finds the file there.
      for (const folders of [
        [inner, work],
        [work, inner],
      ]) {
        const resolver = new FileResolver({ folders });
        expect(await inGit(resolver, path.join(inner, 'a.txt'), 'file')).toBe(true);
      }
    });

    it('an lstat that fails otherwise than "not there": counted as one; each folder looked at once, all in the workspace', async () => {
      const fs = counting();
      const failing: FileSystem = {
        ...fs,
        lstat: (p) =>
          p === path.join(work, 'src', 'HEAD')
            ? Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
            : fs.lstat(p),
      };
      const resolver = new FileResolver({ folders: [work] }, failing);
      expect(await inGit(resolver, path.join(work, 'src', 'app.ts'), 'file')).toBe(true);
      const plain = new FileResolver({ folders: [work] }, fs);
      fs.asked.length = 0;
      await inGit(plain, path.join(work, 'src', 'app.ts'), 'file');
      await inGit(plain, path.join(work, 'src', 'sub', 'b.ts'), 'file');
      const heads = fs.asked.filter((p) => p.endsWith(`${path.sep}HEAD`));
      expect(heads).toEqual([
        path.join(work, 'HEAD'),
        path.join(work, 'src', 'HEAD'),
        path.join(work, 'src', 'sub', 'HEAD'),
      ]);
      expect(notInside(fs.asked)).toEqual([]);
    });
  });
});

/** What `lstat` says: a stand-in for a file, a folder or a link. */
const kind = (what: 'file' | 'directory' | 'link'): FileKind => ({
  isFile: () => what === 'file',
  isDirectory: () => what === 'directory',
  isSymbolicLink: () => what === 'link',
});

describe('the path rules of Windows (SPEC-CHAT-12)', () => {
  const win = path.win32;
  /** A stand-in file system of Windows: files, folders and links, case-insensitive. */
  const files = new Set(['c:\\work\\src\\app.ts', 'c:\\work\\a b.ts', 'd:\\other\\x.ts']);
  const folders = new Set(['c:\\work', 'c:\\work\\src', 'c:\\work\\docs', 'd:\\other']);
  const links = new Map([
    ['c:\\work\\docs\\x.md', '\\\\attacker\\share\\x.md'],
    ['c:\\work\\docs\\unc.md', '\\\\?\\UNC\\attacker\\share\\x.md'],
    ['c:\\work\\docs\\nt.md', '\\??\\UNC\\attacker\\share\\x.md'],
    ['c:\\work\\docs\\out.ts', 'D:\\other\\x.ts'],
    ['c:\\work\\docs\\in.ts', '..\\src\\app.ts'],
    ['c:\\work\\docs\\nul.ts', 'NUL'],
  ]);
  const fs: FileSystem & { asked: string[] } = {
    asked: [],
    realpath: (p) => {
      fs.asked.push(p);
      return folders.has(p.toLowerCase())
        ? Promise.resolve(p)
        : Promise.reject(new Error('ENOENT'));
    },
    lstat: (p) => {
      fs.asked.push(p);
      const key = p.toLowerCase();
      if (links.has(key)) return Promise.resolve(kind('link'));
      if (folders.has(key)) return Promise.resolve(kind('directory'));
      if (files.has(key)) return Promise.resolve(kind('file'));
      return Promise.reject(new Error('ENOENT'));
    },
    readlink: (p) => {
      fs.asked.push(p);
      const target = links.get(p.toLowerCase());
      return target === undefined ? Promise.reject(new Error('EINVAL')) : Promise.resolve(target);
    },
  };
  const resolver = () => new FileResolver({ folders: ['C:\\work'] }, fs, win, true);
  const outside = () => fs.asked.filter((p) => !p.toLowerCase().startsWith('c:\\work'));

  it('finds C:\\ paths in a workspace folder, any case, with forward slashes too', async () => {
    expect(await resolver().resolve('C:\\work\\src\\app.ts:3')).toMatchObject({
      line: 3,
      file: 'C:\\work\\src\\app.ts',
    });
    expect(await resolver().resolve('c:/WORK/src/app.ts')).toBeDefined();
    expect(await resolver().resolve('src\\app.ts')).toBeDefined();
    expect(await resolver().resolve('a b.ts')).toBeDefined();
    // A link in the workspace to a file in it.
    expect(await resolver().resolve('docs\\in.ts')).toMatchObject({
      file: 'C:\\work\\docs\\in.ts',
    });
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
      '\\\\?\\UNC\\attacker\\share\\a.ts',
      '\\??\\C:\\work\\src\\app.ts',
      '\\\\.\\pipe\\x.ts',
      '..\\..\\Windows\\win.ini',
    ]) {
      expect(await resolver().resolve(candidate), candidate).toBeUndefined();
    }
    expect(fs.asked.filter((p) => p !== 'C:\\work')).toEqual([]);
  });

  it('point 5: never looks up a reserved device name, with any extension, in any segment', async () => {
    fs.asked.length = 0;
    for (const candidate of [
      'C:\\work\\CON',
      'src\\nul.txt',
      'NUL.ts',
      'con.ts.',
      'COM1.log',
      'lpt9.md',
      'src\\aux.d.ts',
      'prn\\a.ts',
      'C:\\work\\src\\CONOUT$.ts',
    ]) {
      expect(await resolver().resolve(candidate), candidate).toBeUndefined();
    }
    expect(fs.asked.filter((p) => p !== 'C:\\work')).toEqual([]);
    // A link to a device is no file either: the device is never asked about.
    expect(await resolver().resolve('docs\\nul.ts')).toBeUndefined();
    expect(fs.asked.some((p) => /\\nul$/i.test(p))).toBe(false);
    expect(isDeviceName('console.ts')).toBe(false);
    expect(isDeviceName('COM10.ts')).toBe(false);
    expect(isDeviceName('nul. ')).toBe(true);
  });

  it('point 1: a link to a network share or another drive is no file, and is never followed', async () => {
    fs.asked.length = 0;
    for (const candidate of ['docs\\x.md', 'docs\\unc.md', 'docs\\nt.md', 'docs\\out.ts']) {
      expect(await resolver().resolve(candidate), candidate).toBeUndefined();
    }
    expect(outside()).toEqual([]);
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
