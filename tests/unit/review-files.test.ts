// SPEC-CHG-04, FR-CHG-02 (#232): where the native diff editor finds a changed file, with a real
// temporary folder. Only a file in a workspace folder by real path: a workspace folder below the
// Git root (a session in `pkg/`), a file outside every folder, a link out of a folder (the file's
// own, its folder's, a dangling one), a link inside, a missing file and folder, a folder, a
// workspace folder opened through a link, and no workspace folder at all. A path with an empty
// segment (a leading `/`) is refused, and a resolver looks the folders up once for many files
// (review 1 of #232).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceFiles } from '../../src/review/files';

describe('resolve: a changed file in a workspace folder, by real path', () => {
  let dir: string;
  let repo: string;
  let pkg: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'oc-files-')));
    repo = join(dir, 'repo');
    pkg = join(repo, 'pkg');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(pkg, 'src'), { recursive: true });
    mkdirSync(join(repo, 'other'));
    mkdirSync(join(dir, 'outside'));
    writeFileSync(join(pkg, 'src', 'a.ts'), 'a\n');
    writeFileSync(join(repo, 'other', 'b.ts'), 'b\n');
    writeFileSync(join(dir, 'outside', 'secret.txt'), 'secret\n');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('a file in the workspace folder below the Git root, and a missing one or one in a missing folder', async () => {
    const files = workspaceFiles(() => [pkg]);
    expect(await files.root(pkg)).toBe(repo);
    expect(await files.resolve(repo, 'pkg/src/a.ts')).toEqual({
      file: join(pkg, 'src', 'a.ts'),
      exists: true,
    });
    expect(await files.resolve(repo, 'pkg/src/gone.ts')).toEqual({
      file: join(pkg, 'src', 'gone.ts'),
      exists: false,
    });
    expect(await files.resolve(repo, 'pkg/gone/deeper/x.ts')).toEqual({
      file: join(pkg, 'gone', 'deeper', 'x.ts'),
      exists: false,
    });
  });

  it('refuses a file outside every workspace folder: elsewhere in the repo, out of it by `..`, an empty path', async () => {
    const files = workspaceFiles(() => [pkg]);
    expect(await files.resolve(repo, 'other/b.ts')).toBeUndefined();
    expect(await files.resolve(repo, 'pkg/../other/b.ts')).toBeUndefined();
    expect(await files.resolve(repo, '../outside/secret.txt')).toBeUndefined();
    expect(await files.resolve(repo, '')).toBeUndefined();
    expect(await files.resolve(repo, 'pkg')).toBeUndefined();
    expect(await workspaceFiles(() => []).resolve(repo, 'pkg/src/a.ts')).toBeUndefined();
  });

  it('refuses a path with an empty segment: a leading `/` (no URI can carry it), `//`, a trailing `/`', async () => {
    const files = workspaceFiles(() => [pkg]);
    for (const path of [
      '/pkg/src/a.ts',
      '//pkg/src/a.ts',
      'pkg//src/a.ts',
      'pkg/src/a.ts/',
      '/',
      '//',
    ]) {
      expect(await files.resolve(repo, path), path).toBeUndefined();
    }
    expect(await files.resolve(repo, 'pkg/src/a.ts')).toEqual({
      file: join(pkg, 'src', 'a.ts'),
      exists: true,
    });
  });

  it('resolver: the workspace folders are looked up once for 0, 1, 30 and 1,000 files, with the answers of `resolve`', async () => {
    const folders = vi.fn(() => [pkg]);
    const files = workspaceFiles(folders);
    for (const n of [0, 1, 30, 1_000]) {
      folders.mockClear();
      const resolve = await files.resolver(repo);
      const paths = Array.from({ length: n }, (_, index) =>
        index === 0 ? 'pkg/src/a.ts' : `pkg/src/f${String(index)}.ts`,
      );
      const found = await Promise.all(paths.map((path) => resolve(path)));
      expect(folders, String(n)).toHaveBeenCalledTimes(1);
      expect(found.filter((file) => file?.exists === true)).toHaveLength(Math.min(n, 1));
      expect(found.filter((file) => file?.exists === false)).toHaveLength(Math.max(n - 1, 0));
    }
    const resolve = await files.resolver(repo);
    expect(await resolve('other/b.ts')).toBeUndefined();
    expect(await resolve('/pkg/src/a.ts')).toBeUndefined();
    expect(await resolve('')).toBeUndefined();
  });

  it('refuses a link out of the folder (the file, its folder), a folder; a dangling link is gone; a link inside is the file', async () => {
    symlinkSync(join(dir, 'outside', 'secret.txt'), join(pkg, 'leak.txt'));
    symlinkSync(join(dir, 'outside'), join(pkg, 'outdir'));
    symlinkSync(join(pkg, 'src', 'a.ts'), join(pkg, 'alias.ts'));
    symlinkSync(join(pkg, 'nowhere.ts'), join(pkg, 'dangling.ts'));
    symlinkSync(join(pkg, 'src'), join(pkg, 'srclink'));
    const files = workspaceFiles(() => [pkg]);
    expect(await files.resolve(repo, 'pkg/leak.txt')).toBeUndefined();
    expect(await files.resolve(repo, 'pkg/outdir/secret.txt')).toBeUndefined();
    expect(await files.resolve(repo, 'pkg/outdir/new.txt')).toBeUndefined();
    expect(await files.resolve(repo, 'pkg/src')).toBeUndefined();
    expect(await files.resolve(repo, 'pkg/srclink')).toBeUndefined();
    expect(await files.resolve(repo, 'pkg/dangling.ts')).toEqual({
      file: join(pkg, 'dangling.ts'),
      exists: false,
    });
    expect(await files.resolve(repo, 'pkg/alias.ts')).toEqual({
      file: join(pkg, 'alias.ts'),
      exists: true,
    });
    expect(await files.resolve(repo, 'pkg/srclink/a.ts')).toEqual({
      file: join(pkg, 'srclink', 'a.ts'),
      exists: true,
    });
  });

  it('a workspace folder opened through a link: its files by the name the user gave, nothing outside', async () => {
    const linked = join(dir, 'linked');
    symlinkSync(repo, linked);
    const files = workspaceFiles(() => [linked]);
    expect(await files.root(join(linked, 'pkg'))).toBe(linked);
    expect(await files.resolve(linked, 'other/b.ts')).toEqual({
      file: join(linked, 'other', 'b.ts'),
      exists: true,
    });
    expect(await files.resolve(linked, '../outside/secret.txt')).toBeUndefined();
    // The real path of the repo, not named as a workspace folder: refused.
    expect(await files.resolve(repo, 'other/b.ts')).toBeUndefined();
  });
});
