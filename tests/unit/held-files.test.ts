// SPEC-CHG-08, SPEC-CHG-09 (#358): the hold note and the data-loss guard of held edits. A file
// counts as changed when its text differs from the first read, the request's patch no longer
// applies, or it had unsaved changes since; once changed it stays changed. A file the guard cannot
// read, one without a first read (a reload), and the files after the first 1000 cannot be checked.
// 0, 1, 50 and 1000 files; a disk change, unsaved changes, both; refreshes one at a time.
import { describe, expect, it } from 'vitest';
import type { FileNow } from '../../src/review/files';
import { HeldFiles, MAX_TRACKED_FILES } from '../../src/review/heldFiles';
import type { PermissionRequest } from '../../src/store/model';

const flush = async (times = 10) => {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const patchOf = (path: string) =>
  [
    `Index: ${path}`,
    '='.repeat(67),
    `--- ${path}`,
    `+++ ${path}`,
    '@@ -1,1 +1,1 @@',
    '-old',
    '+new',
    '',
  ].join('\n');

const request = (id: string, paths: string[]): PermissionRequest => ({
  id,
  sessionID: 'ses_a',
  action: 'edit',
  resources: [],
  save: [],
  raw: {
    metadata: {
      files: paths.map((path) => ({
        file: path,
        patch: patchOf(path),
        status: 'modified',
        additions: 1,
        deletions: 1,
      })),
    },
  },
});

function setup(requests: PermissionRequest[]) {
  const files = new Map<string, FileNow>();
  const listeners = new Set<() => void>();
  let pending = requests;
  const lines: string[] = [];
  const reads: string[] = [];
  const held = new HeldFiles({
    store: {
      permissions: () => pending,
      session: () => ({ directory: '/ws' }),
      onDidChange: (listener) => {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      },
    },
    held: () => true,
    read: (file) => {
      reads.push(file);
      return Promise.resolve(files.get(file) ?? { state: 'unreadable' });
    },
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
    setPending: (next: PermissionRequest[]) => {
      pending = next;
      changed();
    },
  };
}

const text = (value: string, dirty = false): FileNow => ({ state: 'text', text: value, dirty });

const none = { unsaved: [], changed: [], unknown: [], untracked: 0 };

describe('the files of held edits (HeldFiles)', () => {
  it('knows nothing of 0 files; a file outside the workspace folders cannot be checked', async () => {
    const { held, files, changed } = setup([request('per_0', []), request('per_1', ['out.ts'])]);
    files.set('/ws/out.ts', { state: 'unreadable' });
    changed();
    await flush();
    expect(held.state('per_0')).toEqual(none);
    expect(held.state('per_1')).toEqual({ ...none, unknown: [0] });
    expect(await held.check(request('per_1', ['out.ts']))).toEqual({ risky: [0], untracked: 0 });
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
    expect(await held.check(request('per_1', paths))).toEqual({ risky: [0, 1], untracked: 0 });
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

  it('a refresh that started before a check never clears what the check found', async () => {
    const { held, files, changed } = setup([request('per_1', ['a.ts'])]);
    files.set('/ws/a.ts', text('old\n'));
    changed();
    await flush();
    const slow = held.refresh();
    files.set('/ws/a.ts', text('mine\n'));
    expect((await held.check(request('per_1', ['a.ts']))).risky).toEqual([0]);
    files.set('/ws/a.ts', text('old\n'));
    await slow;
    await held.refresh();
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
});
