// SPEC-CHG-08, SPEC-CHG-09 (#358): the hold note and the data-loss guard of held edits. A file
// counts as changed when its text differs from the first read, the request's patch no longer
// applies, or it had unsaved changes since; once changed it stays changed. A move is guarded on its
// old path (the patch's file, which Accept deletes) and its new path (must stay as first seen). A
// file the guard cannot read, one without a first read (a reload), and the files after the first
// 1000 cannot be checked; a text with U+FFFD is lossy. 0, 1, 50 and 1000 files; a disk change,
// unsaved changes, both; refreshes one at a time; Windows paths and a linked folder.
import { describe, expect, it } from 'vitest';
import type { FileNow } from '../../src/review/files';
import { HeldFiles, heldKey, MAX_TRACKED_FILES, placeHeld } from '../../src/review/heldFiles';
import type { PermissionRequest } from '../../src/store/model';

const flush = async (times = 10) => {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const patchOf = (path: string, hunks = ['@@ -1,1 +1,1 @@', '-old', '+new']) =>
  [`Index: ${path}`, '='.repeat(67), `--- ${path}`, `+++ ${path}`, ...hunks, ''].join('\n');

interface Entry {
  file: string;
  patch?: string;
}

const request = (id: string, paths: (string | Entry)[]): PermissionRequest => ({
  id,
  sessionID: 'ses_a',
  action: 'edit',
  resources: [],
  save: [],
  raw: {
    metadata: {
      files: paths.map((one) => {
        const entry = typeof one === 'string' ? { file: one } : one;
        return {
          file: entry.file,
          patch: entry.patch ?? patchOf(entry.file),
          status: 'modified',
          additions: 1,
          deletions: 1,
        };
      }),
    },
  },
});

/** A move of `patch` (P1): one entry under the new path, its patch headed by the old one. */
const move = (from: string, to: string, hunks?: string[]): Entry => ({
  file: to,
  patch: patchOf(from, hunks),
});

function setup(
  requests: PermissionRequest[],
  options: {
    directory?: string;
    platform?: NodeJS.Platform;
    place?: (file: string) => string;
  } = {},
) {
  const files = new Map<string, FileNow>();
  const listeners = new Set<() => void>();
  let pending = requests;
  const lines: string[] = [];
  const reads: string[] = [];
  /** The next read waits for this (once): a read that started earlier and ends later. */
  let gate: Promise<void> | undefined;
  const held = new HeldFiles({
    store: {
      permissions: () => pending,
      session: () => ({ directory: options.directory ?? '/ws' }),
      onDidChange: (listener) => {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      },
    },
    held: () => true,
    read: (file) => {
      reads.push(file);
      const now = files.get(file) ?? { state: 'unreadable' };
      const wait = gate;
      gate = undefined;
      return wait ? wait.then(() => now) : Promise.resolve(now);
    },
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.place ? { place: options.place } : {}),
    log: { debug: (line) => lines.push(line) },
  });
  const changed = () => {
    for (const listener of listeners) listener();
  };
  return {
    held,
    files,
    lines,
    reads,
    changed,
    /** The next read gets the file as it is now and ends once `release` runs. */
    holdNextRead: () => {
      let release = () => undefined as void;
      gate = new Promise((resolve) => {
        release = resolve;
      });
      return release;
    },
    setPending: (next: PermissionRequest[]) => {
      pending = next;
      changed();
    },
  };
}

const text = (value: string, dirty = false): FileNow => ({ state: 'text', text: value, dirty });

const none = { unsaved: [], changed: [], unknown: [], lossy: [], untracked: 0 };

describe('the files of held edits (HeldFiles)', () => {
  it('knows nothing of 0 files; a file outside the workspace folders cannot be checked', async () => {
    const { held, files, changed } = setup([request('per_0', []), request('per_1', ['out.ts'])]);
    files.set('/ws/out.ts', { state: 'unreadable' });
    changed();
    await flush();
    expect(held.state('per_0')).toEqual(none);
    expect(held.state('per_1')).toEqual({ ...none, unknown: [0] });
    expect(await held.check(request('per_1', ['out.ts']))).toEqual({
      risky: [0],
      changed: [],
      lossy: [],
      untracked: 0,
    });
  });

  it('sees a disk change, unsaved changes, and both; unsaved changes stay counted once saved', async () => {
    const paths = ['a.ts', 'b.ts', 'c.ts'];
    const { held, files, changed } = setup([request('per_1', paths)]);
    for (const path of paths) files.set(`/ws/${path}`, text('old\n'));
    changed();
    await flush();
    expect(held.state('per_1')).toEqual(none);
    // a.ts changed on disk (the patch no longer applies); b.ts has unsaved changes.
    files.set('/ws/a.ts', text('mine\n'));
    files.set('/ws/b.ts', text('old\n', true));
    await held.refresh();
    expect(held.state('per_1')).toEqual({ ...none, unsaved: [1], changed: [0, 1] });
    // b.ts saved back to its first text, a.ts restored: both stay changed (over-warn).
    files.set('/ws/a.ts', text('old\n'));
    files.set('/ws/b.ts', text('old\n'));
    expect(await held.check(request('per_1', paths))).toEqual({
      risky: [0, 1],
      changed: [0, 1],
      lossy: [],
      untracked: 0,
    });
    expect(held.state('per_1')).toEqual({ ...none, changed: [0, 1] });
  });

  it('sees a change that keeps the patch applying (the hash differs)', async () => {
    const { held, files, changed } = setup([request('per_1', ['a.ts'])]);
    files.set('/ws/a.ts', text('old\nmore\n'));
    changed();
    await flush();
    files.set('/ws/a.ts', text('old\nother\n'));
    expect((await held.check(request('per_1', ['a.ts']))).risky).toEqual([0]);
  });

  it('cannot check a request it has not read yet (a reload): no first text to compare with', async () => {
    const { held, files } = setup([]);
    files.set('/ws/a.ts', text('old\n'));
    files.set('/ws/b.ts', text('else\n'));
    expect(await held.check(request('per_9', ['a.ts', 'b.ts']))).toEqual({
      risky: [0, 1],
      changed: [1],
      lossy: [],
      untracked: 0,
    });
    expect(held.state('per_9')).toEqual({ ...none, changed: [1], unknown: [0] });
  });

  it('keeps a change when the file turns unreadable or a link; that file cannot be checked', async () => {
    const { held, files, changed } = setup([request('per_1', ['a.ts', 'b.ts'])]);
    files.set('/ws/a.ts', text('old\n'));
    files.set('/ws/b.ts', text('old\n'));
    changed();
    await flush();
    files.set('/ws/a.ts', text('mine\n'));
    await held.refresh();
    files.set('/ws/a.ts', { state: 'link', target: '/elsewhere/a.ts' });
    files.set('/ws/b.ts', { state: 'unreadable' });
    await held.refresh();
    expect(held.state('per_1')).toEqual({ ...none, changed: [0], unknown: [1] });
    expect((await held.check(request('per_1', ['a.ts', 'b.ts']))).risky).toEqual([0, 1]);
  });

  it('cannot check a relative path without the session folder, or a read that fails', async () => {
    const held = new HeldFiles({
      store: {
        permissions: () => [],
        session: () => ({}),
        onDidChange: () => ({ dispose: () => undefined }),
      },
      held: () => true,
      read: () => Promise.reject(new Error('EIO')),
      log: { debug: () => undefined },
    });
    expect((await held.check(request('per_1', ['a.ts', '/abs/b.ts']))).risky).toEqual([0, 1]);
  });

  it('a reading that started before a check and ends after it never clears what the check found', async () => {
    const { held, files, changed, holdNextRead } = setup([request('per_1', ['a.ts'])]);
    files.set('/ws/a.ts', text('old\n'));
    changed();
    await flush();
    // The refresh reads the unchanged text now, but its reading ends only after the check merged.
    const release = holdNextRead();
    const slow = held.refresh();
    files.set('/ws/a.ts', text('mine\n'));
    expect((await held.check(request('per_1', ['a.ts']))).risky).toEqual([0]);
    expect(held.state('per_1')?.changed).toEqual([0]);
    release();
    await slow;
    expect(held.state('per_1')?.changed).toEqual([0]);
  });

  it('reads only the files an event names, one refresh at a time, and tells only a change', async () => {
    const { held, files, changed, reads } = setup([request('per_1', ['a.ts', 'b.ts'])]);
    files.set('/ws/a.ts', text('old\n'));
    files.set('/ws/b.ts', text('old\n'));
    changed();
    await flush();
    const told: string[][] = [];
    held.onDidChange((ids) => told.push([...ids]));
    reads.length = 0;
    expect(held.watches('/ws/a.ts')).toBe(true);
    expect(held.watches('/ws/./sub/../a.ts')).toBe(true);
    expect(held.watches('/ws/other.ts')).toBe(false);
    await held.refresh(['/ws/a.ts']);
    expect(reads).toEqual(['/ws/a.ts']);
    expect(told).toEqual([]);
    // Two refreshes meanwhile run one after the other, the second with both files.
    reads.length = 0;
    files.set('/ws/b.ts', text('mine\n'));
    const first = held.refresh(['/ws/a.ts']);
    const second = held.refresh(['/ws/b.ts']);
    await Promise.all([first, second]);
    expect(reads.filter((file) => file === '/ws/b.ts').length).toBe(1);
    expect(told).toEqual([['per_1']]);
  });

  it('reads 50 files, and the first 1000 of more; the rest are untracked; names counts and IDs only', async () => {
    const many = Array.from(
      { length: MAX_TRACKED_FILES + 5 },
      (_, index) => `f${String(index)}.ts`,
    );
    const { held, files, changed, lines, reads } = setup([
      request('per_50', many.slice(0, 50)),
      request('per_big', many),
    ]);
    for (const path of many) files.set(`/ws/${path}`, text('old\n'));
    changed();
    await flush(40);
    expect(held.state('per_50')?.changed).toEqual([]);
    expect(held.state('per_big')?.untracked).toBe(5);
    expect((await held.check(request('per_big', many))).untracked).toBe(5);
    expect(reads.filter((file) => file === `/ws/f${String(MAX_TRACKED_FILES)}.ts`)).toEqual([]);
    expect(lines.join('\n')).not.toContain('f1.ts');
    expect(lines.some((line) => line.includes('per_big'))).toBe(true);
  });

  it('forgets a request that is no longer pending', async () => {
    const { held, files, changed, setPending } = setup([request('per_1', ['a.ts'])]);
    files.set('/ws/a.ts', text('old\n'));
    changed();
    await flush();
    expect(held.state('per_1')).toBeDefined();
    setPending([]);
    expect(held.state('per_1')).toBeUndefined();
  });

  describe('a move of `patch` (review 2 of issue 358)', () => {
    const RENAME: string[] = [];

    it('a move with content, neither path touched, is clean; both paths are watched', async () => {
      const moved = request('per_1', [move('/ws/mv.ts', 'moved.ts')]);
      const { held, files, changed } = setup([moved]);
      files.set('/ws/mv.ts', text('old\n'));
      files.set('/ws/moved.ts', { state: 'missing' });
      changed();
      await flush();
      expect(held.state('per_1')).toEqual(none);
      expect(await held.check(moved)).toEqual({
        risky: [],
        changed: [],
        lossy: [],
        untracked: 0,
      });
      expect(held.watches('/ws/mv.ts')).toBe(true);
      expect(held.watches('/ws/moved.ts')).toBe(true);
    });

    it('an edit of the old path is a change, with content or a rename without any', async () => {
      for (const hunks of [undefined, RENAME]) {
        const moved = request('per_1', [move('/ws/mv.ts', 'moved.ts', hunks)]);
        const { held, files, changed } = setup([moved]);
        files.set('/ws/mv.ts', text('old\n'));
        files.set('/ws/moved.ts', { state: 'missing' });
        changed();
        await flush();
        expect(held.state('per_1'), String(hunks)).toEqual(none);
        // The user edits the old file while the move is held.
        files.set('/ws/mv.ts', text('old\nmine\n'));
        await held.refresh(['/ws/mv.ts']);
        expect(held.state('per_1')?.changed, String(hunks)).toEqual([0]);
        expect((await held.check(moved)).changed, String(hunks)).toEqual([0]);
      }
    });

    it('a file created at the new path meanwhile is a change; an old path outside cannot be checked', async () => {
      const moved = request('per_1', [move('/ws/mv.ts', 'moved.ts'), move('/out/x.ts', 'x.ts')]);
      const { held, files, changed } = setup([moved]);
      files.set('/ws/mv.ts', text('old\n'));
      files.set('/ws/moved.ts', { state: 'missing' });
      files.set('/ws/x.ts', { state: 'missing' });
      changed();
      await flush();
      expect(held.state('per_1')).toEqual({ ...none, unknown: [1] });
      files.set('/ws/moved.ts', text('mine\n'));
      await held.refresh(['/ws/moved.ts']);
      expect(held.state('per_1')).toEqual({ ...none, changed: [0], unknown: [1] });
    });

    it('vouches for the old text of an untouched move only', async () => {
      const moved = request('per_1', [move('/ws/mv.ts', 'moved.ts')]);
      const { held, files, changed } = setup([moved]);
      files.set('/ws/mv.ts', text('old\n'));
      files.set('/ws/moved.ts', { state: 'missing' });
      changed();
      await flush();
      expect(await held.vouch('per_1', 0, text('old\n'))).toBe(true);
      expect(await held.vouch('per_1', 0, text('old\nmine\n'))).toBe(false);
      expect(await held.vouch('per_1', 0, text('old\n', true))).toBe(false);
      files.set('/ws/moved.ts', text('mine\n'));
      expect(await held.vouch('per_1', 0, text('old\n'))).toBe(false);
      expect(await held.vouch('per_1', 1, text('old\n'))).toBe(false);
      expect(await held.vouch('per_x', 0, text('old\n'))).toBe(false);
    });
  });

  it('marks a text with U+FFFD as lossy (not UTF-8): Accept must confirm it, it is no change', async () => {
    // The patch leaves the line with U+FFFD alone: only the file's text tells.
    const lossy: Entry = {
      file: 'l.ts',
      patch: patchOf('l.ts', ['@@ -1,2 +1,2 @@', '-old', '+new', ' caf\uFFFD']),
    };
    const { held, files, changed } = setup([request('per_1', [lossy, 'a.ts'])]);
    files.set('/ws/l.ts', text('old\ncaf\uFFFD\n'));
    files.set('/ws/a.ts', text('old\n'));
    changed();
    await flush();
    expect(held.state('per_1')).toEqual({ ...none, lossy: [0] });
    expect(await held.check(request('per_1', [lossy, 'a.ts']))).toEqual({
      risky: [0],
      changed: [],
      lossy: [0],
      untracked: 0,
    });
    expect(await held.vouch('per_1', 0, text('old\ncaf\uFFFD\n'))).toBe(false);
  });

  it('matches Windows paths without case, and a linked folder by its own path', async () => {
    expect(heldKey('C:\\ws\\A.ts', 'win32')).toBe(heldKey('c:\\ws\\sub\\..\\a.ts', 'win32'));
    expect(heldKey('/ws/A.ts', 'linux')).not.toBe(heldKey('/ws/a.ts', 'linux'));
    const windows = setup([request('per_1', ['a.ts'])], {
      directory: 'C:\\ws',
      platform: 'win32',
    });
    windows.files.set('C:\\ws\\a.ts', text('old\n'));
    windows.changed();
    await flush();
    expect(windows.held.state('per_1')).toEqual(none);
    expect(windows.held.watches('c:\\ws\\a.ts')).toBe(true);
    windows.files.set('C:\\ws\\a.ts', text('mine\n'));
    await windows.held.refresh(['c:\\WS\\a.ts']);
    expect(windows.held.state('per_1')?.changed).toEqual([0]);
    // OpenCode names the real path of a folder the workspace opened through a link.
    const place = (file: string) => file.replace(/^\/real\/ws\//, '/ws/');
    const linked = setup([request('per_1', ['a.ts'])], { directory: '/real/ws', place });
    linked.files.set('/ws/a.ts', text('old\n'));
    linked.changed();
    await flush();
    expect(linked.held.state('per_1')).toEqual(none);
    expect(linked.held.watches('/ws/a.ts')).toBe(true);
    expect(linked.held.watches('/real/ws/a.ts')).toBe(true);
  });

  it("names a file under a linked folder's real path under the folder (placeHeld)", () => {
    const folders = [
      { named: '/ws', real: '/real/ws' },
      { named: '/home/me/nested', real: '/data/nested' },
    ];
    // No folder, a file under none, the folder itself.
    expect(placeHeld([], '/real/ws/a.ts', 'linux')).toBe('/real/ws/a.ts');
    expect(placeHeld(folders, '/elsewhere/a.ts', 'linux')).toBe('/elsewhere/a.ts');
    expect(placeHeld(folders, '/real/ws', 'linux')).toBe('/real/ws');
    // Under the real path, deep, and in a folder whose name starts with `..`.
    expect(placeHeld(folders, '/real/ws/a.ts', 'linux')).toBe('/ws/a.ts');
    expect(placeHeld(folders, '/data/nested/src/deep/b.ts', 'linux')).toBe(
      '/home/me/nested/src/deep/b.ts',
    );
    expect(placeHeld(folders, '/real/ws/..cfg/x', 'linux')).toBe('/ws/..cfg/x');
    // Already under the named path; out of the real path through `..`.
    expect(placeHeld(folders, '/ws/a.ts', 'linux')).toBe('/ws/a.ts');
    expect(placeHeld(folders, '/real/ws/../other/a.ts', 'linux')).toBe('/real/ws/../other/a.ts');
    // Windows: without case, and another drive is outside.
    const windows = [{ named: 'C:\\ws', real: 'D:\\real\\ws' }];
    expect(placeHeld(windows, 'd:\\REAL\\ws\\a.ts', 'win32')).toBe('C:\\ws\\a.ts');
    expect(placeHeld(windows, 'E:\\real\\ws\\a.ts', 'win32')).toBe('E:\\real\\ws\\a.ts');
  });
});
