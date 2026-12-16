// The four client instruction levels (SPEC-CFG-03) and the project file's guards (F14, FR-CFG-16):
// trusted only, its real path inside the session root folder, a regular file of at most 128 KiB.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { combinedText, type Level } from '../../src/instructions/combined';
import {
  type LevelSources,
  MAX_LEVEL_BYTES,
  PROJECT_FILE,
  readLevelFile,
  readLevels,
} from '../../src/instructions/levels';

const WINDOWS = process.platform === 'win32';

let box: string;
let root: string;

beforeEach(() => {
  box = realpathSync(mkdtempSync(join(tmpdir(), 'levels-')));
  root = join(box, 'repo');
  mkdirSync(root);
});

afterEach(() => {
  rmSync(box, { recursive: true, force: true });
});

const write = (path: string, text: string | Buffer) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

const all = (on: boolean): Record<Level, boolean> => ({
  default: on,
  user: on,
  workspace: on,
  project: on,
});

const sources = (extra: Partial<LevelSources> = {}): LevelSources => ({
  enabled: all(true),
  shippedDefault: 'SHIPPED',
  defaultOverride: '',
  user: '',
  workspaceFile: join(box, 'storage', 'instructions', 'workspace.md'),
  root,
  trusted: true,
  ...extra,
});

describe('readLevelFile (F14)', () => {
  it('a missing file is missing; a file of 1 line, 0 bytes and exactly 128 KiB is read', async () => {
    const file = join(root, PROJECT_FILE);
    expect(await readLevelFile(file, root)).toEqual({ kind: 'missing' });
    write(file, 'One line');
    expect(await readLevelFile(file, root)).toEqual({ kind: 'text', text: 'One line' });
    write(file, '');
    expect(await readLevelFile(file, root)).toEqual({ kind: 'text', text: '' });
    write(file, 'x'.repeat(MAX_LEVEL_BYTES));
    const read = await readLevelFile(file, root);
    expect(read.kind === 'text' && read.text.length).toBe(MAX_LEVEL_BYTES);
  });

  it('128 KiB + 1 byte is too large', async () => {
    const file = join(root, PROJECT_FILE);
    write(file, 'x'.repeat(MAX_LEVEL_BYTES + 1));
    expect(await readLevelFile(file, root)).toEqual({
      kind: 'too-large',
      size: MAX_LEVEL_BYTES + 1,
    });
  });

  it('a folder in its place is unreadable', async () => {
    mkdirSync(join(root, PROJECT_FILE), { recursive: true });
    expect(await readLevelFile(join(root, PROJECT_FILE), root)).toEqual({
      kind: 'unreadable',
      reason: 'not a regular file',
    });
  });

  it.skipIf(WINDOWS)(
    'M1 (#407 review): a FIFO in its place is unreadable at once, never opened',
    async () => {
      mkdirSync(join(root, '.opencode'));
      execFileSync('mkfifo', [join(root, PROJECT_FILE)]);
      expect(await readLevelFile(join(root, PROJECT_FILE), root)).toEqual({
        kind: 'unreadable',
        reason: 'not a regular file',
      });
    },
  );

  it.skipIf(WINDOWS)('a symbolic link to a device is not read', async () => {
    mkdirSync(join(root, '.opencode'));
    symlinkSync('/dev/zero', join(root, PROJECT_FILE));
    expect((await readLevelFile(join(root, PROJECT_FILE), root)).kind).toBe('unreadable');
  });

  it.skipIf(WINDOWS)(
    'a symbolic link out of the folder (e.g. to a key file) is not read',
    async () => {
      const secret = join(box, 'id_ed25519');
      write(secret, 'PRIVATE KEY');
      mkdirSync(join(root, '.opencode'));
      symlinkSync(secret, join(root, PROJECT_FILE));
      expect(await readLevelFile(join(root, PROJECT_FILE), root)).toEqual({
        kind: 'unreadable',
        reason: 'outside the folder',
      });
    },
  );

  it.skipIf(WINDOWS)('a `.opencode` folder that links out of the folder is not read', async () => {
    write(join(box, 'elsewhere', 'vscode-instructions.md'), 'OUTSIDE');
    symlinkSync(join(box, 'elsewhere'), join(root, '.opencode'));
    expect((await readLevelFile(join(root, PROJECT_FILE), root)).kind).toBe('unreadable');
  });

  it.skipIf(WINDOWS)('a symbolic link that stays inside the folder is read', async () => {
    write(join(root, 'docs', 'agent.md'), 'INSIDE');
    mkdirSync(join(root, '.opencode'));
    symlinkSync(join(root, 'docs', 'agent.md'), join(root, PROJECT_FILE));
    expect(await readLevelFile(join(root, PROJECT_FILE), root)).toEqual({
      kind: 'text',
      text: 'INSIDE',
    });
  });
});

describe('readLevels (SPEC-CFG-03, FR-CFG-16)', () => {
  it('all four levels with text, in order; the combined file has them all', async () => {
    write(join(box, 'storage', 'instructions', 'workspace.md'), 'WORKSPACE');
    write(join(root, PROJECT_FILE), 'PROJECT');
    const { levels } = await readLevels(sources({ user: 'USER' }));
    expect(levels.map((level) => [level.level, level.state, level.text])).toEqual([
      ['default', 'enabled', 'SHIPPED'],
      ['user', 'enabled', 'USER'],
      ['workspace', 'enabled', 'WORKSPACE'],
      ['project', 'enabled', 'PROJECT'],
    ]);
    expect(combinedText(levels).indexOf('PROJECT')).toBeGreaterThan(
      combinedText(levels).indexOf('WORKSPACE'),
    );
  });

  it('the default override replaces the shipped default; an empty override does not', async () => {
    expect((await readLevels(sources({ defaultOverride: 'MINE' }))).levels[0]?.text).toBe('MINE');
    expect((await readLevels(sources({ defaultOverride: ' \n' }))).levels[0]?.text).toBe('SHIPPED');
  });

  it('nothing set: default enabled, the others empty', async () => {
    const { levels } = await readLevels(sources());
    expect(levels.map((level) => level.state)).toEqual(['enabled', 'empty', 'empty', 'empty']);
  });

  it('AC-3: disabled levels are not read and not in the file', async () => {
    write(join(root, PROJECT_FILE), 'PROJECT');
    const { levels, files } = await readLevels(sources({ enabled: all(false), user: 'USER' }));
    expect(levels.map((level) => level.state)).toEqual([
      'disabled',
      'disabled',
      'disabled',
      'disabled',
    ]);
    expect(files).toEqual({});
    expect(combinedText(levels)).not.toContain('PROJECT');
  });

  it('FR-CFG-16: untrusted, the project file is not read', async () => {
    write(join(root, PROJECT_FILE), 'PROJECT');
    const { levels, files } = await readLevels(sources({ trusted: false }));
    expect(levels[3]).toEqual({ level: 'project', state: 'untrusted' });
    expect(files.project).toBeUndefined();
  });

  it('a window without a folder: no workspace file and no project level', async () => {
    const { levels } = await readLevels(sources({ workspaceFile: undefined, root: undefined }));
    expect(levels.slice(2).map((level) => level.state)).toEqual(['empty', 'empty']);
  });

  it('a too large project file is left out with its state; the other levels stay', async () => {
    write(join(root, PROJECT_FILE), 'x'.repeat(MAX_LEVEL_BYTES + 1));
    const { levels, files } = await readLevels(sources({ user: 'USER' }));
    expect(levels[3]).toEqual({ level: 'project', state: 'too-large', bytes: MAX_LEVEL_BYTES + 1 });
    expect(files.project).toEqual({ kind: 'too-large', size: MAX_LEVEL_BYTES + 1 });
    expect(combinedText(levels)).toContain('USER');
  });
});
