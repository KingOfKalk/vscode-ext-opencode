// The delete of the extension's OpenCode data (#430, SPEC-INST-14) on real folders: only the fixed
// folders of this workspace's storage go (and on request those of the windows without a folder),
// never the storage folders themselves, other workspaces' data, a link's target or a workspace
// folder; a failure is reported with what is left, never as done.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  dataTargets,
  type DeleteFs,
  deleteData,
  MAX_LEFT,
  type TargetResult,
} from '../../src/instance/dataDelete';

let base: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'opencode-data-delete-')));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

/** Every file and link below `dir` with its content (a link: its target), for byte comparisons. */
function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (current: string) => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      const stats = lstatSync(path);
      const key = relative(dir, path);
      if (stats.isSymbolicLink()) files[key] = `link`;
      else if (stats.isDirectory()) {
        files[`${key}/`] = '';
        walk(path);
      } else files[key] = readFileSync(path, 'latin1');
    }
  };
  if (existsSync(dir)) walk(dir);
  return files;
}

/** A storage folder as the extension fills it: the database with its WAL, and the instructions. */
function fill(storage: string, mark: string, database = 'opencode.db'): void {
  mkdirSync(join(storage, 'opencode'), { recursive: true });
  mkdirSync(join(storage, 'instructions'), { recursive: true });
  writeFileSync(join(storage, 'opencode', database), `SQLite ${mark} sk-secret-${mark}`);
  writeFileSync(join(storage, 'opencode', `${database}-wal`), `wal ${mark}`);
  writeFileSync(join(storage, 'instructions', 'workspace.md'), `workspace level ${mark}`);
  writeFileSync(join(storage, 'instructions', 'combined.md'), `combined ${mark}`);
}

/** VS Code's layout: `workspaceStorage/<hash>/<extension>` and `globalStorage/<extension>`. */
function layout(workspaces: number, extension = 'kingofkalk.vscode-ext-opencode') {
  const user = join(base, 'User');
  const storages = Array.from({ length: workspaces }, (_unused, index) =>
    join(user, 'workspaceStorage', `hash${String(index)}`, extension),
  );
  storages.forEach((storage, index) => {
    fill(storage, `w${String(index)}`);
    // Something of VS Code next to the extension's folder, and a file of the extension's own.
    writeFileSync(join(storage, '..', 'state.vscdb'), `state ${String(index)}`);
    writeFileSync(join(storage, 'other.txt'), 'kept');
  });
  const global = join(user, 'globalStorage', extension);
  fill(global, 'global', 'no-workspace.db');
  writeFileSync(join(global, 'other.txt'), 'kept');
  return { user, storages, global };
}

const states = (results: TargetResult[]) =>
  results.map(({ target, outcome }) => `${target.scope}/${target.kind}: ${outcome.state}`);

describe('dataTargets (#430)', () => {
  it('a workspace: its database and instructions folders; with the second choice also those of the windows without a folder', () => {
    expect(dataTargets('/s', '/g', false)).toEqual([
      { scope: 'workspace', kind: 'database', root: '/s' },
      { scope: 'workspace', kind: 'instructions', root: '/s' },
    ]);
    expect(dataTargets('/s', '/g', true)).toEqual([
      { scope: 'workspace', kind: 'database', root: '/s' },
      { scope: 'workspace', kind: 'instructions', root: '/s' },
      { scope: 'noWorkspace', kind: 'database', root: '/g' },
      { scope: 'noWorkspace', kind: 'instructions', root: '/g' },
    ]);
  });

  it('a window without a folder: the folders of the global storage, whatever the choice', () => {
    const expected = [
      { scope: 'noWorkspace', kind: 'database', root: '/g' },
      { scope: 'noWorkspace', kind: 'instructions', root: '/g' },
    ];
    expect(dataTargets(undefined, '/g', false)).toEqual(expected);
    expect(dataTargets(undefined, '/g', true)).toEqual(expected);
  });
});

describe('deleteData: what goes (#430)', () => {
  it('0 workspaces: a storage folder that does not exist has nothing to delete, and nothing else changes', async () => {
    const { user, global } = layout(0);
    const before = snapshot(user);
    const missing = join(user, 'workspaceStorage', 'never', 'kingofkalk.vscode-ext-opencode');
    const results = await deleteData(dataTargets(missing, global, false));
    expect(states(results)).toEqual([
      'workspace/database: missing',
      'workspace/instructions: missing',
    ]);
    expect(snapshot(user)).toEqual(before);
  });

  it('1 workspace: its two folders go; the storage folder, its other files, VS Code files and the global storage stay', async () => {
    const { user, storages, global } = layout(1);
    const [storage] = storages as [string];
    const before = snapshot(user);
    const results = await deleteData(dataTargets(storage, global, false));
    expect(states(results)).toEqual([
      'workspace/database: deleted',
      'workspace/instructions: deleted',
    ]);
    // opencode.db, its WAL and the folder; workspace.md, combined.md and the folder.
    expect(results.map(({ outcome }) => outcome.state === 'deleted' && outcome.removed)).toEqual([
      3, 3,
    ]);
    expect(results.map(({ path }) => path)).toEqual([
      join(storage, 'opencode'),
      join(storage, 'instructions'),
    ]);
    const after = snapshot(user);
    const gone = Object.keys(before).filter((key) => !(key in after));
    expect(gone.sort()).toEqual(
      [
        'opencode/',
        'opencode/opencode.db',
        'opencode/opencode.db-wal',
        'instructions/',
        'instructions/workspace.md',
        'instructions/combined.md',
      ]
        .map((name) => relative(user, join(storage, name)) + (name.endsWith('/') ? '/' : ''))
        .sort(),
    );
    for (const key of Object.keys(after)) expect(after[key]).toBe(before[key]);
    expect(existsSync(storage)).toBe(true);
  });

  it('3 workspaces: only the data of this one goes', async () => {
    const { user, storages, global } = layout(3);
    const [first, second, third] = storages as [string, string, string];
    const others = [snapshot(join(first, '..')), snapshot(join(third, '..')), snapshot(global)];
    const results = await deleteData(dataTargets(second, global, false));
    expect(states(results)).toEqual([
      'workspace/database: deleted',
      'workspace/instructions: deleted',
    ]);
    expect([snapshot(join(first, '..')), snapshot(join(third, '..')), snapshot(global)]).toEqual(
      others,
    );
    expect(snapshot(join(second, '..'))).toEqual({
      'kingofkalk.vscode-ext-opencode/': '',
      [join('kingofkalk.vscode-ext-opencode', 'other.txt')]: 'kept',
      'state.vscdb': 'state 1',
    });
    expect(existsSync(user)).toBe(true);
  });

  it('the second choice: the folders of the windows without a folder go too, the global storage folder stays', async () => {
    const { storages, global } = layout(1);
    const results = await deleteData(dataTargets(storages[0], global, true));
    expect(states(results)).toEqual([
      'workspace/database: deleted',
      'workspace/instructions: deleted',
      'noWorkspace/database: deleted',
      'noWorkspace/instructions: deleted',
    ]);
    expect(snapshot(global)).toEqual({ 'other.txt': 'kept' });
  });

  it('a window without a folder: the global folders go, no workspace storage is touched', async () => {
    const { storages, global } = layout(3);
    const before = storages.map((storage) => snapshot(storage));
    const results = await deleteData(dataTargets(undefined, global, false));
    expect(states(results)).toEqual([
      'noWorkspace/database: deleted',
      'noWorkspace/instructions: deleted',
    ]);
    expect(storages.map((storage) => snapshot(storage))).toEqual(before);
  });

  it('a storage folder without the target folders: missing, nothing else changes', async () => {
    const storage = join(base, 'storage');
    mkdirSync(storage);
    writeFileSync(join(storage, 'other.txt'), 'kept');
    const results = await deleteData(dataTargets(storage, join(base, 'global'), true));
    expect(states(results)).toEqual([
      'workspace/database: missing',
      'workspace/instructions: missing',
      'noWorkspace/database: missing',
      'noWorkspace/instructions: missing',
    ]);
    expect(snapshot(storage)).toEqual({ 'other.txt': 'kept' });
  });

  it('a path with spaces and non-ASCII characters, in the storage path and in file names', async () => {
    const storage = join(base, 'Workspace Störage ✓ 日本語', 'kingofkalk.vscode-ext-opencode');
    fill(storage, 'ü');
    writeFileSync(join(storage, 'instructions', 'Notiz für später ✓.md'), 'x');
    mkdirSync(join(storage, 'opencode', 'Unter Ordner ß'));
    writeFileSync(join(storage, 'opencode', 'Unter Ordner ß', 'datei 1.txt'), 'x');
    const results = await deleteData(dataTargets(storage, join(base, 'global'), false));
    expect(states(results)).toEqual([
      'workspace/database: deleted',
      'workspace/instructions: deleted',
    ]);
    expect(readdirSync(storage)).toEqual([]);
  });

  it('very large: 1,000 files in nested folders and a name of 200 characters', async () => {
    const storage = join(base, 'storage');
    fill(storage, 'large');
    for (let folder = 0; folder < 10; folder++) {
      const dir = join(storage, 'opencode', `f${String(folder)}`, 'deeper');
      mkdirSync(dir, { recursive: true });
      for (let file = 0; file < 100; file++) writeFileSync(join(dir, `${String(file)}.bin`), 'x');
    }
    writeFileSync(join(storage, 'instructions', 'n'.repeat(200)), 'x');
    const [database, instructions] = await deleteData(dataTargets(storage, join(base, 'g'), false));
    // 1,000 files, 20 folders, the two files of `fill` and the folder itself.
    expect(database?.outcome).toEqual({ state: 'deleted', removed: 1_023 });
    expect(instructions?.outcome).toEqual({ state: 'deleted', removed: 4 });
    expect(readdirSync(storage)).toEqual([]);
  });
});

describe('deleteData: guards (#430)', () => {
  it('a link inside the target pointing outside: the link goes, never what it points to', async () => {
    const storage = join(base, 'storage');
    fill(storage, 'links');
    const outside = join(base, 'outside');
    mkdirSync(join(outside, 'folder'), { recursive: true });
    writeFileSync(join(outside, 'file.txt'), 'outside file');
    writeFileSync(join(outside, 'folder', 'inner.txt'), 'outside folder');
    symlinkSync(join(outside, 'folder'), join(storage, 'opencode', 'to-folder'), 'dir');
    symlinkSync(join(outside, 'file.txt'), join(storage, 'instructions', 'to-file.md'), 'file');
    symlinkSync(join(base, 'nowhere'), join(storage, 'opencode', 'dangling'));
    const before = snapshot(outside);
    const results = await deleteData(dataTargets(storage, join(base, 'g'), false));
    expect(states(results)).toEqual([
      'workspace/database: deleted',
      'workspace/instructions: deleted',
    ]);
    expect(snapshot(outside)).toEqual(before);
    expect(readdirSync(storage)).toEqual([]);
  });

  it('a target folder that is a link: refused, neither the link nor its target is touched', async () => {
    const storage = join(base, 'storage');
    mkdirSync(storage);
    const outside = join(base, 'elsewhere');
    fill(outside, 'elsewhere');
    symlinkSync(join(outside, 'opencode'), join(storage, 'opencode'), 'dir');
    symlinkSync(join(outside, 'instructions'), join(storage, 'instructions'), 'dir');
    const before = snapshot(outside);
    const results = await deleteData(dataTargets(storage, join(base, 'g'), false));
    expect(results.map(({ outcome }) => outcome)).toEqual([
      { state: 'refused', reason: 'link' },
      { state: 'refused', reason: 'link' },
    ]);
    expect(snapshot(outside)).toEqual(before);
    expect(lstatSync(join(storage, 'opencode')).isSymbolicLink()).toBe(true);
  });

  it('a storage folder reached through a link (a linked user data folder): resolved, its folders go, the link stays', async () => {
    const real = join(base, 'real-storage');
    fill(real, 'linked');
    const linked = join(base, 'linked-storage');
    symlinkSync(real, linked, 'dir');
    const results = await deleteData(dataTargets(linked, join(base, 'g'), false));
    expect(states(results)).toEqual([
      'workspace/database: deleted',
      'workspace/instructions: deleted',
    ]);
    expect(results.map(({ path }) => path)).toEqual([
      join(real, 'opencode'),
      join(real, 'instructions'),
    ]);
    expect(readdirSync(real)).toEqual([]);
    expect(lstatSync(linked).isSymbolicLink()).toBe(true);
  });

  it('a target that is a file, not a folder: refused and kept', async () => {
    const storage = join(base, 'storage');
    mkdirSync(storage);
    writeFileSync(join(storage, 'opencode'), 'a file');
    const [database] = await deleteData(dataTargets(storage, join(base, 'g'), false));
    expect(database?.outcome).toEqual({ state: 'refused', reason: 'notFolder' });
    expect(readFileSync(join(storage, 'opencode'), 'utf8')).toBe('a file');
  });

  it('a storage path that is not absolute: refused, nothing is resolved against the working directory', async () => {
    const results = await deleteData(dataTargets('relative/storage', 'also/relative', true));
    expect(results.map(({ outcome }) => outcome)).toEqual(
      Array.from({ length: 4 }, () => ({ state: 'refused', reason: 'notAbsolute' })),
    );
  });

  it('a workspace folder that overlaps a target: refused both ways, the project file stays', async () => {
    const storage = join(base, 'storage');
    fill(storage, 'protect');
    // A workspace folder inside the database folder, with the project file of SPEC-CFG-03.
    const inside = join(storage, 'opencode', 'project');
    mkdirSync(join(inside, '.opencode'), { recursive: true });
    writeFileSync(join(inside, '.opencode', 'vscode-instructions.md'), 'project level');
    const [database, instructions] = await deleteData(
      dataTargets(storage, join(base, 'g'), false),
      { protect: [inside] },
    );
    expect(database?.outcome).toEqual({ state: 'refused', reason: 'protected' });
    expect(instructions?.outcome.state).toBe('deleted');
    expect(readFileSync(join(inside, '.opencode', 'vscode-instructions.md'), 'utf8')).toBe(
      'project level',
    );
    // A storage inside a workspace folder: its targets are inside the folder.
    const workspace = join(base, 'workspace');
    const nested = join(workspace, '.storage');
    fill(nested, 'nested');
    const results = await deleteData(dataTargets(nested, join(base, 'g'), false), {
      protect: [workspace],
    });
    expect(results.map(({ outcome }) => outcome)).toEqual([
      { state: 'refused', reason: 'protected' },
      { state: 'refused', reason: 'protected' },
    ]);
    expect(Object.keys(snapshot(nested))).toHaveLength(6);
  });

  it('a protected folder next to the storage does not block it', async () => {
    const storage = join(base, 'storage');
    fill(storage, 'next');
    const results = await deleteData(dataTargets(storage, join(base, 'g'), false), {
      protect: [join(base, 'storage-other'), join(base, 'stor')],
    });
    expect(states(results)).toEqual([
      'workspace/database: deleted',
      'workspace/instructions: deleted',
    ]);
  });
});

/** The real file system, with `fail` deciding which calls throw which code. */
function failing(fail: (call: keyof DeleteFs, path: string) => string | undefined): DeleteFs {
  const real: DeleteFs = {
    realpath: (path) => Promise.resolve(realpathSync(path)),
    lstat: (path) => Promise.resolve(lstatSync(path)),
    readdir: (path) => Promise.resolve(readdirSync(path)),
    unlink: (path) => {
      unlinkSync(path);
      return Promise.resolve();
    },
    rmdir: (path) => {
      rmdirSync(path);
      return Promise.resolve();
    },
  };
  const wrap =
    <K extends keyof DeleteFs>(call: K) =>
    (path: string) => {
      const code = fail(call, path);
      if (code !== undefined) {
        return Promise.reject(Object.assign(new Error(`${code}: ${call} ${path}`), { code }));
      }
      return (real[call] as (path: string) => Promise<never>)(path);
    };
  return {
    realpath: wrap('realpath'),
    lstat: wrap('lstat'),
    readdir: wrap('readdir'),
    unlink: wrap('unlink'),
    rmdir: wrap('rmdir'),
  };
}

describe('deleteData: a delete that fails is never reported as done (#430)', () => {
  it('a file that cannot be removed (the database in use): failed, with what was removed and what is left; the next target still goes', async () => {
    const storage = join(base, 'storage');
    fill(storage, 'busy');
    const fs = failing((call, path) =>
      call === 'unlink' && path.endsWith('opencode.db') ? 'EACCES' : undefined,
    );
    const [database, instructions] = await deleteData(
      dataTargets(storage, join(base, 'g'), false),
      { fs },
    );
    expect(database?.outcome).toEqual({
      state: 'failed',
      removed: 1,
      left: [join('opencode', 'opencode.db'), 'opencode'],
      leftCount: 2,
      error: 'EACCES',
    });
    expect(instructions?.outcome).toEqual({ state: 'deleted', removed: 3 });
    expect(readdirSync(join(storage, 'opencode'))).toEqual(['opencode.db']);
  });

  it('a folder that cannot be read: failed, nothing removed', async () => {
    const storage = join(base, 'storage');
    fill(storage, 'unreadable');
    const fs = failing((call, path) =>
      call === 'readdir' && path.endsWith('opencode') ? 'EACCES' : undefined,
    );
    const [database] = await deleteData(dataTargets(storage, join(base, 'g'), false), { fs });
    expect(database?.outcome).toMatchObject({
      state: 'failed',
      removed: 0,
      leftCount: 1,
      left: ['opencode'],
    });
    expect(readdirSync(join(storage, 'opencode')).sort()).toEqual([
      'opencode.db',
      'opencode.db-wal',
    ]);
  });

  it('a storage folder that cannot be resolved (not ENOENT): failed, nothing touched', async () => {
    const storage = join(base, 'storage');
    fill(storage, 'resolve');
    const fs = failing((call, path) =>
      call === 'realpath' && path === storage ? 'EACCES' : undefined,
    );
    const results = await deleteData(dataTargets(storage, join(base, 'g'), false), { fs });
    expect(results.map(({ outcome }) => outcome.state)).toEqual(['failed', 'failed']);
    expect(Object.keys(snapshot(storage))).toHaveLength(6);
  });

  it('a folder that is not at its own real path while the walk enters it (swapped for a link): left, not followed', async () => {
    const storage = join(base, 'storage');
    fill(storage, 'swap');
    mkdirSync(join(storage, 'opencode', 'sub'));
    writeFileSync(join(storage, 'opencode', 'sub', 'x'), 'x');
    const fs = failing(() => undefined);
    const realpath = (path: string) => failing(() => undefined).realpath(path);
    fs.realpath = (path) =>
      path.endsWith('sub') ? Promise.resolve(join(base, 'outside')) : realpath(path);
    const [database] = await deleteData(dataTargets(storage, join(base, 'g'), false), { fs });
    expect(database?.outcome).toMatchObject({
      state: 'failed',
      left: [join('opencode', 'sub'), 'opencode'],
      error: 'moved',
    });
    expect(readFileSync(join(storage, 'opencode', 'sub', 'x'), 'utf8')).toBe('x');
  });

  it('a target that resolves elsewhere although it is no link (swapped after its check, a mount): refused as moved, nothing touched', async () => {
    const storage = join(base, 'storage');
    fill(storage, 'target');
    const fs = failing(() => undefined);
    const realpath = (path: string) => failing(() => undefined).realpath(path);
    fs.realpath = (path) =>
      path === join(realpathSync(storage), 'opencode')
        ? Promise.resolve(join(base, 'outside'))
        : realpath(path);
    const [database] = await deleteData(dataTargets(storage, join(base, 'g'), false), { fs });
    expect(database?.outcome).toEqual({ state: 'refused', reason: 'moved' });
    expect(readFileSync(join(storage, 'opencode', 'opencode.db'), 'utf8')).toBe(
      'SQLite target sk-secret-target',
    );
  });

  it(`names at most ${String(MAX_LEFT)} entries that are left and counts the rest`, async () => {
    const storage = join(base, 'storage');
    mkdirSync(join(storage, 'opencode'), { recursive: true });
    for (let n = 0; n < 30; n++) writeFileSync(join(storage, 'opencode', `${String(n)}.db`), 'x');
    const fs = failing((call) => (call === 'unlink' ? 'EPERM' : undefined));
    const [database] = await deleteData(dataTargets(storage, join(base, 'g'), false), { fs });
    expect(database?.outcome).toMatchObject({ state: 'failed', removed: 0, leftCount: 31 });
    expect(database?.outcome.state === 'failed' && database.outcome.left).toHaveLength(MAX_LEFT);
  });

  it('Windows: a removal refused for a moment (EBUSY) is tried again; one refused 5 times fails', async () => {
    const storage = join(base, 'storage');
    fill(storage, 'win');
    let refusals = 0;
    const brief = failing((call, path) =>
      call === 'unlink' && path.endsWith('opencode.db') && refusals++ < 2 ? 'EBUSY' : undefined,
    );
    const [database] = await deleteData(dataTargets(storage, join(base, 'g'), false), {
      fs: brief,
      platform: 'win32',
      retryDelayMs: 1,
    });
    expect(database?.outcome).toEqual({ state: 'deleted', removed: 3 });
    expect(refusals).toBe(3);

    fill(storage, 'win');
    let tries = 0;
    const stuck = failing((call, path) => {
      if (call === 'unlink' && path.endsWith('opencode.db')) {
        tries++;
        return 'EBUSY';
      }
      return undefined;
    });
    const [again] = await deleteData(dataTargets(storage, join(base, 'g'), false), {
      fs: stuck,
      platform: 'win32',
      retryDelayMs: 1,
    });
    expect(again?.outcome).toMatchObject({ state: 'failed', error: 'EBUSY' });
    expect(tries).toBe(5);
  });

  it('Linux and macOS: EBUSY is not tried again', async () => {
    const storage = join(base, 'storage');
    fill(storage, 'posix');
    let tries = 0;
    const fs = failing((call, path) => {
      if (call === 'unlink' && path.endsWith('opencode.db')) {
        tries++;
        return 'EBUSY';
      }
      return undefined;
    });
    const [database] = await deleteData(dataTargets(storage, join(base, 'g'), false), {
      fs,
      platform: 'linux',
    });
    expect(database?.outcome.state).toBe('failed');
    expect(tries).toBe(1);
  });

  it('Windows: the retries of one delete wait 5 s at most in all, then a removal fails at once', async () => {
    const storage = join(base, 'storage');
    mkdirSync(join(storage, 'opencode'), { recursive: true });
    for (let n = 0; n < 10; n++) writeFileSync(join(storage, 'opencode', `${String(n)}.db`), 'x');
    let tries = 0;
    const fs = failing((call) => {
      if (call !== 'unlink') return undefined;
      tries++;
      return 'EBUSY';
    });
    const [database] = await deleteData(dataTargets(storage, join(base, 'g'), false), {
      fs,
      platform: 'win32',
      retryDelayMs: 10,
      retryBudgetMs: 50,
    });
    // 5 waits of 10 ms: the first file is tried 5 times (4 waits), the second twice (1 wait), the
    // other 8 once each.
    expect(tries).toBe(5 + 2 + 8);
    expect(database?.outcome).toMatchObject({ state: 'failed', removed: 0, leftCount: 11 });
  });

  it('a folder swapped for a link to a folder outside right after its check (a racing process): the outside files stay, the target fails', async () => {
    const storage = join(base, 'storage');
    const outside = join(base, 'outside-user-data');
    mkdirSync(join(storage, 'opencode', 'sub'), { recursive: true });
    writeFileSync(join(storage, 'opencode', 'opencode.db'), 'db');
    writeFileSync(join(storage, 'opencode', 'sub', 'x'), 'x');
    mkdirSync(outside);
    writeFileSync(join(outside, 'precious.txt'), 'must survive');
    const sub = join(storage, 'opencode', 'sub');
    const fs = failing(() => undefined);
    let swapped = false;
    fs.realpath = (path) => {
      const real = realpathSync(path);
      if (path === sub && !swapped) {
        // Another process swaps the folder for a link right after the check.
        swapped = true;
        renameSync(sub, join(base, 'moved-away'));
        symlinkSync(outside, sub);
      }
      return Promise.resolve(real);
    };
    const [database] = await deleteData(dataTargets(storage, join(base, 'g'), false), { fs });
    expect(swapped).toBe(true);
    expect(readFileSync(join(outside, 'precious.txt'), 'utf8')).toBe('must survive');
    expect(database?.outcome).toMatchObject({ state: 'failed', error: 'moved' });
    expect(database?.outcome.state === 'failed' && database.outcome.left).toContain(
      join('opencode', 'sub'),
    );
  });

  it('a folder swapped for a link between its listing and the removal of its files: the outside files stay', async () => {
    const storage = join(base, 'storage');
    const outside = join(base, 'outside-user-data');
    mkdirSync(join(storage, 'opencode', 'sub'), { recursive: true });
    writeFileSync(join(storage, 'opencode', 'sub', 'precious.txt'), 'inside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'precious.txt'), 'must survive');
    const sub = join(storage, 'opencode', 'sub');
    const fs = failing(() => undefined);
    const lstat = (path: string) => failing(() => undefined).lstat(path);
    let swapped = false;
    fs.lstat = (path) => {
      if (path === join(sub, 'precious.txt') && !swapped) {
        swapped = true;
        renameSync(sub, join(base, 'moved-away'));
        symlinkSync(outside, sub);
      }
      return lstat(path);
    };
    const [database] = await deleteData(dataTargets(storage, join(base, 'g'), false), { fs });
    expect(swapped).toBe(true);
    expect(readFileSync(join(outside, 'precious.txt'), 'utf8')).toBe('must survive');
    expect(database?.outcome).toMatchObject({ state: 'failed', error: 'moved' });
  });

  it('another device below the target (a bind mount keeps its real path): not entered, its files stay; a target on another device is refused', async () => {
    const storage = join(base, 'storage');
    fill(storage, 'mount');
    const mounted = join(storage, 'opencode', 'mounted');
    mkdirSync(mounted);
    writeFileSync(join(mounted, 'other.txt'), 'other device');
    const lstat = (path: string) => failing(() => undefined).lstat(path);
    const onDevice = (other: string): DeleteFs => {
      const fs = failing(() => undefined);
      fs.lstat = async (path) => {
        const stats = await lstat(path);
        if (path !== other) return stats;
        return {
          isDirectory: () => stats.isDirectory(),
          isSymbolicLink: () => stats.isSymbolicLink(),
          dev: stats.dev + 1,
        };
      };
      return fs;
    };
    const [database, instructions] = await deleteData(
      dataTargets(storage, join(base, 'g'), false),
      { fs: onDevice(mounted) },
    );
    expect(database?.outcome).toMatchObject({
      state: 'failed',
      error: 'mount',
      left: [join('opencode', 'mounted'), 'opencode'],
    });
    expect(readFileSync(join(mounted, 'other.txt'), 'utf8')).toBe('other device');
    expect(existsSync(join(storage, 'opencode', 'opencode.db'))).toBe(false);
    expect(instructions?.outcome.state).toBe('deleted');

    const [refused] = await deleteData(dataTargets(storage, join(base, 'g'), false), {
      fs: onDevice(join(storage, 'opencode')),
    });
    expect(refused?.outcome).toEqual({ state: 'refused', reason: 'mount' });
    expect(readFileSync(join(mounted, 'other.txt'), 'utf8')).toBe('other device');
  });

  it('a target that is or holds a kept folder (the home folder, the OpenCode config folder; e.g. through a storage folder that is a link) is refused; the home folder above the storage is no reason', async () => {
    const storage = join(base, 'storage');
    fill(storage, 'kept');
    const home = join(storage, 'opencode', 'home');
    const config = join(home, '.config', 'opencode');
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, 'opencode.json'), '{}');
    for (const keep of [[home], [config], [join(storage, 'opencode')]]) {
      const [database] = await deleteData(dataTargets(storage, join(base, 'g'), false), { keep });
      expect(database?.outcome).toEqual({ state: 'refused', reason: 'kept' });
    }
    expect(readFileSync(join(config, 'opencode.json'), 'utf8')).toBe('{}');
    // The storage folder is below the home folder, as always.
    const [database] = await deleteData(dataTargets(storage, join(base, 'g'), false), {
      keep: [base, join(base, 'elsewhere')],
    });
    expect(database?.outcome.state).toBe('deleted');
  });
});
