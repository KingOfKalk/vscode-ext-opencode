// The bounded read of a file the user or a repository controls (M1 of the #407 review): a FIFO, a
// device and a folder are refused before they are opened, a file swapped between the checks and
// the open is refused, and a read that does not end is given up.
import { execFileSync } from 'node:child_process';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isInside, readBounded, TIMED_OUT } from '../../src/instance/boundedRead';

const WINDOWS = process.platform === 'win32';

/** What the fake `open` does before the real one: swap the file, or never answer. */
const hooks = vi.hoisted(() => ({
  beforeOpen: undefined as (() => void) | undefined,
  hang: false,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  const open = (...args: Parameters<typeof actual.open>) => {
    if (hooks.hang) return new Promise<never>(() => undefined);
    hooks.beforeOpen?.();
    return actual.open(...args);
  };
  return { ...actual, open };
});

let box: string;

beforeEach(() => {
  box = realpathSync(mkdtempSync(join(tmpdir(), 'bounded-')));
  hooks.beforeOpen = undefined;
  hooks.hang = false;
});

afterEach(() => {
  rmSync(box, { recursive: true, force: true });
});

describe('readBounded (M1 of the #407 review)', () => {
  it('a regular file is read; a missing one is missing', async () => {
    const file = join(box, 'a.md');
    expect(await readBounded(file, { max: 10 })).toEqual({ kind: 'missing' });
    writeFileSync(file, 'text');
    expect(await readBounded(file, { max: 10 })).toEqual({ kind: 'text', text: 'text' });
  });

  it('a folder is refused', async () => {
    mkdirSync(join(box, 'folder'));
    expect(await readBounded(join(box, 'folder'), { max: 10 })).toEqual({
      kind: 'unreadable',
      reason: 'not a regular file',
    });
  });

  it.skipIf(WINDOWS)('a FIFO is refused at once, before it is opened', async () => {
    const fifo = join(box, 'fifo');
    execFileSync('mkfifo', [fifo]);
    const started = Date.now();
    expect(await readBounded(fifo, { max: 10 })).toEqual({
      kind: 'unreadable',
      reason: 'not a regular file',
    });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it.skipIf(WINDOWS)('a device, also behind a symbolic link, is refused', async () => {
    symlinkSync('/dev/zero', join(box, 'zero'));
    for (const path of ['/dev/zero', join(box, 'zero')]) {
      expect(await readBounded(path, { max: 10 }), path).toEqual({
        kind: 'unreadable',
        reason: 'not a regular file',
      });
    }
  });

  it('a file swapped for another between the checks and the open (another inode) is refused', async () => {
    const file = join(box, 'a.md');
    writeFileSync(file, 'CHECKED');
    writeFileSync(join(box, 'other.md'), 'SWAPPED');
    hooks.beforeOpen = () => renameSync(join(box, 'other.md'), file);
    expect(await readBounded(file, { max: 100 })).toEqual({
      kind: 'unreadable',
      reason: 'changed while read',
    });
  });

  it.skipIf(WINDOWS)(
    'a file swapped for a symbolic link out of the folder after the checks is refused',
    async () => {
      const folder = join(box, 'repo');
      mkdirSync(folder);
      const file = join(folder, 'a.md');
      writeFileSync(file, 'CHECKED');
      writeFileSync(join(box, 'secret'), 'SECRET');
      hooks.beforeOpen = () => {
        rmSync(file);
        symlinkSync(join(box, 'secret'), file);
      };
      const read = await readBounded(file, { max: 100, inside: folder });
      expect(read).toEqual({ kind: 'unreadable', reason: 'changed while read' });
    },
  );

  it.skipIf(WINDOWS)(
    'r2-n4: a FIFO swapped in after the check does not block the open, and is refused',
    async () => {
      const file = join(box, 'a.md');
      writeFileSync(file, 'CHECKED');
      hooks.beforeOpen = () => {
        rmSync(file);
        execFileSync('mkfifo', [file]);
      };
      const started = Date.now();
      expect(await readBounded(file, { max: 100, timeoutMs: 10_000 })).toEqual({
        kind: 'unreadable',
        reason: 'changed while read',
      });
      expect(Date.now() - started).toBeLessThan(1000);
    },
  );

  it.skipIf(WINDOWS)(
    'r2-n2: a hard link inside the folder is refused; without a folder it is read',
    async () => {
      const folder = join(box, 'repo');
      mkdirSync(folder);
      writeFileSync(join(box, 'secret'), 'SECRET');
      linkSync(join(box, 'secret'), join(folder, 'a.md'));
      expect(await readBounded(join(folder, 'a.md'), { max: 100, inside: folder })).toEqual({
        kind: 'unreadable',
        reason: 'hard link',
      });
      expect(await readBounded(join(folder, 'a.md'), { max: 100 })).toEqual({
        kind: 'text',
        text: 'SECRET',
      });
    },
  );

  it('a read that does not end is given up after the timeout', async () => {
    const file = join(box, 'a.md');
    writeFileSync(file, 'text');
    hooks.hang = true;
    const started = Date.now();
    expect(await readBounded(file, { max: 10, timeoutMs: 50 })).toEqual({
      kind: 'unreadable',
      reason: TIMED_OUT,
    });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('a file that grows past the limit after the check is too large', async () => {
    const file = join(box, 'a.md');
    writeFileSync(file, 'small');
    hooks.beforeOpen = () => writeFileSync(file, 'x'.repeat(20), { flag: 'a' });
    expect(await readBounded(file, { max: 10 })).toEqual({ kind: 'too-large', size: 11 });
  });
});

describe('isInside (n6 of the #407 review)', () => {
  it('below the root only: not the root, not above, not a sibling with the same prefix', () => {
    const root = join(box, 'repo');
    expect(isInside(root, join(root, 'a'))).toBe(true);
    expect(isInside(root, join(root, '..foo'))).toBe(true);
    expect(isInside(root, root)).toBe(false);
    expect(isInside(root, box)).toBe(false);
    expect(isInside(root, join(box, 'repo2', 'a'))).toBe(false);
    expect(isInside(root, join(box, 'other'))).toBe(false);
  });
});
