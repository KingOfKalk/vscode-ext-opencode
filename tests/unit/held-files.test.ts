// SPEC-CHG-08, SPEC-CHG-09 (#358): the hold note and the data-loss guard of held edits. A file
// counts as changed when its text differs from the first read, the request's patch no longer
// applies, or it had unsaved changes since; once changed it stays changed. A move is guarded on its
// old path (the patch's file, which Accept deletes) and its new path (must stay as first seen). A
// file the guard cannot read, one without a first read (a request first listed by a resync, #368),
// and the files after the first 1000 cannot be checked; a text with U+FFFD is lossy. 0, 1, 50 and
// 1000 files, 1,000 requests; a disk change, unsaved changes, both; refreshes one at a time;
// Windows paths and a linked folder.
import { describe, expect, it } from 'vitest';
import type { FileNow } from '../../src/review/files';
import {
  HeldFiles,
  heldKey,
  MAX_TRACKED_FILES,
  placeHeld,
  READS_AT_ONCE,
} from '../../src/review/heldFiles';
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

/** A 20-line file and a patch of its lines 8 to 14: a change of line 1 keeps the patch applying. */
const FILE_LINES = Array.from({ length: 20 }, (_, index) => `l${String(index + 1)}`);
const FILE = `${FILE_LINES.join('\n')}\n`;
const EDITED = `${['mine', ...FILE_LINES.slice(1)].join('\n')}\n`;
const MIDDLE = ['@@ -8,7 +8,7 @@', ' l8', ' l9', ' l10', '-l11', '+NEW', ' l12', ' l13', ' l14'];

function setup(
  requests: PermissionRequest[],
  options: {
    directory?: string;
    platform?: NodeJS.Platform;
    place?: (file: string) => string;
    /** IDs of requests first listed by a resync. */
    late?: string[];
    /** IDs of requests that are not held at first (a mode that comes later). */
    unheld?: string[];
  } = {},
) {
  const files = new Map<string, FileNow>();
  const listeners = new Set<() => void>();
  // The guard starts before any request is pending, as at activation (no I/O there).
  let pending: PermissionRequest[] = [];
  const lines: string[] = [];
  const reads: string[] = [];
  /** The next read waits for this (once): a read that started earlier and ends later. */
  let gate: Promise<void> | undefined;
  /** Reads of these files (by path) end only when their hold is released: `holdFile`. */
  const holds = new Map<string, Promise<void>>();
  /** The requests the store first learned from a snapshot or resync (all others: a live event). */
  const late = new Set<string>(options.late ?? []);
  /** The requests the session's mode does not hold (yet). */
  const unheld = new Set<string>(options.unheld ?? []);
  const held = new HeldFiles({
    store: {
      permissions: () => pending,
      session: () => ({ directory: options.directory ?? '/ws' }),
      permissionLive: (id) => !late.has(id),
      onDidChange: (listener) => {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      },
    },
    held: (request) => !unheld.has(request.id),
    read: (file) => {
      reads.push(file);
      const now = files.get(file) ?? { state: 'unreadable' };
      const wait = gate ?? holds.get(file);
      gate = undefined;
      return wait ? wait.then(() => now) : Promise.resolve(now);
    },
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.place ? { place: options.place } : {}),
    log: { debug: (line) => lines.push(line) },
  });
  pending = requests;
  const changed = () => {
    for (const listener of listeners) listener();
  };
  return {
    held,
    late,
    unheld,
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
    /** Reads of `file` get the file as it is when they start and end once `release` runs. */
    holdFile: (file: string) => {
      let release = () => undefined as void;
      holds.set(
        file,
        new Promise((resolve) => {
          release = resolve;
        }),
      );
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

  it('a request the store first listed in a resync, checked before and after its read: no first text to compare with (#368)', async () => {
    const { held, files, changed } = setup([request('per_9', ['a.ts', 'b.ts'])], {
      late: ['per_9'],
    });
    files.set('/ws/a.ts', text('old\n'));
    files.set('/ws/b.ts', text('else\n'));
    // Checked before the read of the sync has finished, and again after it.
    changed();
    const early = await held.check(request('per_9', ['a.ts', 'b.ts']));
    await flush();
    const after = await held.check(request('per_9', ['a.ts', 'b.ts']));
    for (const result of [early, after]) {
      expect(result).toEqual({ risky: [0, 1], changed: [1], lossy: [], untracked: 0 });
    }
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
        permissionLive: () => true,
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

  describe('an event while the first read of a request runs (#374)', () => {
    const name = (index: number) => `f${String(index)}.ts`;
    const path = (index: number) => `/ws/${name(index)}`;
    /** A live, held request of `count` files, all as the agent saw them. */
    const started = (count: number) => {
      const paths = Array.from({ length: count }, (_, index) => name(index));
      const live = setup([request('per_1', paths)]);
      for (let index = 0; index < count; index++) live.files.set(path(index), text('old\n'));
      return live;
    };
    const SIZES = [1, 8, 9, 1000];

    it.each(SIZES)(
      'a save during the read of its own file is a change, with %i files',
      async (count) => {
        const { held, files, changed, holdFile } = started(count);
        // The read of the first file started with the old text and ends after the save.
        const release = holdFile(path(0));
        changed();
        await flush();
        expect(held.state('per_1')).toBeUndefined();
        expect(held.watches(path(0))).toBe(true);
        expect(held.watches(path(count - 1))).toBe(true);
        files.set(path(0), text('mine\n'));
        held.notice(path(0));
        release();
        await flush();
        expect(held.state('per_1')).toEqual({ ...none, changed: [0] });
      },
    );

    it.each(SIZES.filter((count) => count > READS_AT_ONCE))(
      'a save before the read of its own file starts is a change, with %i files',
      async (count) => {
        const { held, files, changed, holdFile } = started(count);
        // The first round hangs, so the last file is not read yet (a later round) and its read
        // finds the user's text: it would be its baseline.
        const release = holdFile(path(0));
        changed();
        await flush();
        files.set(path(count - 1), text('mine\n'));
        held.notice(path(count - 1));
        release();
        await flush();
        expect(held.state('per_1')).toEqual({ ...none, changed: [count - 1] });
      },
    );

    it.each(SIZES.filter((count) => count > 1))(
      'a save after the read of its own file, while the request is still read, is a change, with %i files',
      async (count) => {
        const { held, files, changed, holdFile } = started(count);
        // The first file is read, the last one is not (the first read of the request goes on).
        const release = holdFile(path(count - 1));
        changed();
        await flush();
        expect(held.state('per_1')).toBeUndefined();
        files.set(path(0), text('mine\n'));
        held.notice(path(0));
        release();
        await flush();
        expect(held.state('per_1')).toEqual({ ...none, changed: [0] });
      },
    );

    it('a save that leaves the text as it was over-warns while the request is read (the watcher is late)', async () => {
      const { held, changed, holdFile } = started(3);
      const release = holdFile(path(2));
      changed();
      await flush();
      held.notice(path(0));
      release();
      await flush();
      expect(held.state('per_1')).toEqual({ ...none, changed: [0] });
    });

    describe('a move, and the other paths a request can take', () => {
      const others = Array.from({ length: 8 }, (_, index) => `o${String(index)}.ts`);
      const seed = (live: ReturnType<typeof setup>) => {
        for (const other of others) live.files.set(`/ws/${other}`, text('old\n'));
        live.files.set('/ws/mv.ts', text('old\n'));
        live.files.set('/ws/moved.ts', { state: 'missing' });
      };

      it.each(['/ws/mv.ts', '/ws/moved.ts'])(
        'a move in a later round: an event on %s before its read starts is a change',
        async (named) => {
          const live = setup([request('per_1', [...others, move('/ws/mv.ts', 'moved.ts')])]);
          seed(live);
          // The first round hangs, so the move (file 8) is not read yet.
          const release = live.holdFile('/ws/o0.ts');
          live.changed();
          await flush();
          live.held.notice(named);
          release();
          await flush();
          expect(live.held.state('per_1')).toEqual({ ...none, changed: [8] });
        },
      );

      it('a move read in the first round: an event on its new path after its read is a change', async () => {
        const live = setup([request('per_1', [move('/ws/mv.ts', 'moved.ts'), ...others])]);
        seed(live);
        // The move is read; the last file (a later round) is not: the first read goes on.
        const release = live.holdFile('/ws/o7.ts');
        live.changed();
        await flush();
        expect(live.held.state('per_1')).toBeUndefined();
        live.files.set('/ws/moved.ts', text('new file\n'));
        live.held.notice('/ws/moved.ts');
        release();
        await flush();
        expect(live.held.state('per_1')).toEqual({ ...none, changed: [0] });
      });

      it('a request the store first listed in a resync (late): an event makes the file changed, not only unknown', async () => {
        const live = setup([request('per_1', ['f0.ts', 'f1.ts'])], { late: ['per_1'] });
        for (const index of [0, 1]) live.files.set(path(index), text('old\n'));
        const release = live.holdFile(path(0));
        live.changed();
        await flush();
        live.held.notice(path(0));
        release();
        await flush();
        expect(live.held.state('per_1')).toEqual({ ...none, changed: [0], unknown: [1] });
      });

      it('a check during the first read, and an event: the event is kept when the first read replaces the check', async () => {
        const live = setup([request('per_1', ['f0.ts', 'f1.ts'])]);
        for (const index of [0, 1]) live.files.set(path(index), text('old\n'));
        const release = live.holdNextRead();
        live.changed();
        await flush();
        // The check reads both files now (no first text yet: neither can be checked).
        const checked = await live.held.check(request('per_1', ['f0.ts', 'f1.ts']));
        expect(checked.risky).toEqual([0, 1]);
        live.held.notice(path(0));
        release();
        await flush();
        expect(live.held.state('per_1')).toEqual({ ...none, changed: [0] });
      });

      it('a request that leaves the store during its first read: no more rounds, no state, no event', async () => {
        const live = setup([
          request(
            'per_1',
            Array.from({ length: 1000 }, (_, i) => name(i)),
          ),
        ]);
        for (let index = 0; index < 1000; index++) live.files.set(path(index), text('old\n'));
        const fired: (readonly string[])[] = [];
        live.held.onDidChange((ids) => fired.push(ids));
        const release = live.holdFile(path(0));
        live.changed();
        await flush();
        live.setPending([]);
        expect(live.held.watches(path(0))).toBe(false);
        live.held.notice(path(0));
        release();
        await flush();
        expect(live.reads).toHaveLength(READS_AT_ONCE);
        expect(live.held.state('per_1')).toBeUndefined();
        expect(fired).toEqual([]);
        expect(live.lines).toEqual([]);
      });

      it('a request that leaves and comes back during its first read gets a first read of its own', async () => {
        const req = request('per_1', ['f0.ts', 'f1.ts']);
        const live = setup([req]);
        for (const index of [0, 1]) live.files.set(path(index), text('old\n'));
        const release = live.holdFile(path(0));
        live.changed();
        await flush();
        live.setPending([]);
        live.setPending([req]);
        release();
        await flush();
        // Two reads started, one of them merged: one "Watching" line.
        expect(live.lines.filter((line) => line.startsWith('Watching'))).toHaveLength(1);
        expect(live.held.state('per_1')).toEqual(none);
      });
    });

    it('a move: an event naming either path before its read ends is a change', async () => {
      for (const named of ['/ws/mv.ts', '/ws/moved.ts']) {
        const { held, files, changed, holdFile } = setup([
          request('per_1', [move('/ws/mv.ts', 'moved.ts'), 'other.ts']),
        ]);
        files.set('/ws/mv.ts', text('old\n'));
        files.set('/ws/moved.ts', { state: 'missing' });
        files.set('/ws/other.ts', text('old\n'));
        const release = holdFile('/ws/mv.ts');
        changed();
        await flush();
        expect(held.watches(named)).toBe(true);
        held.notice(named);
        release();
        await flush();
        expect(held.state('per_1')).toEqual({ ...none, changed: [0] });
      }
    });

    it('0 files: nothing to watch, an event changes nothing', async () => {
      const { held, changed } = setup([request('per_1', [])]);
      changed();
      held.notice('/ws/a.ts');
      await flush();
      expect(held.watches('/ws/a.ts')).toBe(false);
      expect(held.state('per_1')).toEqual(none);
    });

    it('an event for a file that is not in the request has no effect', async () => {
      const { held, files, changed, holdFile } = started(9);
      files.set('/ws/elsewhere.ts', text('x\n'));
      const release = holdFile(path(0));
      changed();
      await flush();
      expect(held.watches('/ws/elsewhere.ts')).toBe(false);
      held.notice('/ws/elsewhere.ts');
      release();
      await flush();
      expect(held.state('per_1')).toEqual(none);
    });

    it('an event after the first read has finished is left to refresh, as before', async () => {
      const { held, files, changed } = started(2);
      changed();
      await flush();
      held.notice(path(0));
      expect(held.state('per_1')).toEqual(none);
      files.set(path(0), text('mine\n'));
      await held.refresh([path(0)]);
      expect(held.state('per_1')).toEqual({ ...none, changed: [0] });
    });
  });

  describe('a request first listed by a resync has no baseline (#368)', () => {
    it('all files of a late request cannot be checked, also those still as the agent saw them', async () => {
      // A hunk in the middle of a 20-line file: a change of line 1 leaves the patch applying.
      const lines = Array.from({ length: 20 }, (_, index) => `l${String(index + 1)}`);
      const middle = [
        '@@ -8,7 +8,7 @@',
        ' l8',
        ' l9',
        ' l10',
        '-l11',
        '+NEW',
        ' l12',
        ' l13',
        ' l14',
      ];
      const late = request('per_late', [
        { file: 'a.ts', patch: patchOf('a.ts', middle) },
        { file: 'b.ts', patch: patchOf('b.ts', middle) },
      ]);
      const { held, files, changed } = setup([late], { late: ['per_late'] });
      // The user saved a change to a.ts while the stream was down; b.ts is as it was.
      files.set('/ws/a.ts', text(['mine', ...lines.slice(1)].join('\n') + '\n'));
      files.set('/ws/b.ts', text(lines.join('\n') + '\n'));
      changed();
      await flush();
      expect(held.state('per_late')).toEqual({ ...none, unknown: [0, 1] });
      expect(await held.check(late)).toEqual({
        risky: [0, 1],
        changed: [],
        lossy: [],
        untracked: 0,
      });
      // Later reads never make a baseline of it, so the files stay "cannot be checked".
      await held.refresh();
      expect(held.state('per_late')).toEqual({ ...none, unknown: [0, 1] });
      expect(await held.vouch('per_late', 1, text(lines.join('\n') + '\n'))).toBe(false);
    });

    it('a late file the patch no longer applies to, or with unsaved changes, is still changed', async () => {
      const late = request('per_late', ['a.ts', 'b.ts', 'c.ts']);
      const { held, files, changed } = setup([late], { late: ['per_late'] });
      files.set('/ws/a.ts', text('else\n'));
      files.set('/ws/b.ts', text('old\n', true));
      files.set('/ws/c.ts', text('old\n'));
      changed();
      await flush();
      expect(held.state('per_late')).toEqual({
        ...none,
        unsaved: [1],
        changed: [0, 1],
        unknown: [2],
      });
      expect((await held.check(late)).risky).toEqual([0, 1, 2]);
    });

    it('a request read live keeps its baseline across a reconnect, one first listed there has none', async () => {
      const live = request('per_live', ['a.ts']);
      const { held, files, changed, late, setPending } = setup([live]);
      files.set('/ws/a.ts', text('old\n'));
      changed();
      await flush();
      expect(held.state('per_live')).toEqual(none);
      // The stream drops; the user changes the file; the resync lists the request again, and a new
      // request the store never heard of live.
      files.set('/ws/b.ts', text('old\n'));
      const fresh = request('per_new', ['b.ts']);
      late.add('per_new');
      setPending([request('per_live', ['a.ts']), fresh]);
      await flush();
      expect(held.state('per_live')).toEqual(none);
      expect(held.state('per_new')).toEqual({ ...none, unknown: [0] });
      files.set('/ws/a.ts', text('old\nmine\n'));
      expect((await held.check(live)).changed).toEqual([0]);
      expect(held.state('per_live')).toEqual({ ...none, changed: [0] });
      expect((await held.check(fresh)).risky).toEqual([0]);
    });

    it('0, 1 and 50 files', async () => {
      const fifty = Array.from({ length: 50 }, (_, index) => `f${String(index)}.ts`);
      const { held, files, changed } = setup(
        [request('per_0', []), request('per_1', ['a.ts']), request('per_50', fifty)],
        { late: ['per_0', 'per_1', 'per_50'] },
      );
      files.set('/ws/a.ts', text('old\n'));
      for (const path of fifty) files.set(`/ws/${path}`, text('old\n'));
      changed();
      await flush(20);
      expect(held.state('per_0')).toEqual(none);
      expect(held.state('per_1')).toEqual({ ...none, unknown: [0] });
      expect(held.state('per_50')?.unknown).toEqual(fifty.map((_, index) => index));
      expect(held.state('per_50')?.changed).toEqual([]);
    });

    it('a late move cannot be checked on either path; an edit of the old path is still seen as before the resync read', async () => {
      const moved = request('per_mv', [move('/ws/mv.ts', 'moved.ts')]);
      const { held, files, changed } = setup([moved], { late: ['per_mv'] });
      files.set('/ws/mv.ts', text('old\n'));
      files.set('/ws/moved.ts', { state: 'missing' });
      changed();
      await flush();
      expect(held.state('per_mv')).toEqual({ ...none, unknown: [0] });
      // Even a new file at the new path is not a change here: there is no first state of it.
      files.set('/ws/moved.ts', text('mine\n'));
      expect((await held.check(moved)).risky).toEqual([0]);
      // The old path no longer matches the patch: a change, whatever the baseline.
      files.set('/ws/mv.ts', text('else\n'));
      expect((await held.check(moved)).changed).toEqual([0]);
    });

    it('a request of more than 1000 files: the first 1000 cannot be checked, the rest are untracked', async () => {
      const many = Array.from(
        { length: MAX_TRACKED_FILES + 5 },
        (_, index) => `f${String(index)}.ts`,
      );
      const big = request('per_big', many);
      const { held, files, changed } = setup([big], { late: ['per_big'] });
      for (const path of many) files.set(`/ws/${path}`, text('old\n'));
      changed();
      await flush(200);
      const state = held.state('per_big');
      expect(state?.unknown.length).toBe(MAX_TRACKED_FILES);
      expect(state?.untracked).toBe(5);
    });

    it('a resync that lists 1,000 held requests: each late one cannot be checked, the live ones keep their baseline', async () => {
      const ids = Array.from({ length: 1000 }, (_, index) => `per_${String(index)}`);
      const live = new Set(ids.filter((_, index) => index % 10 === 0));
      const requests = ids.map((id, index) => request(id, [`f${String(index)}.ts`]));
      const { held, files, changed } = setup(requests, {
        late: ids.filter((id) => !live.has(id)),
      });
      ids.forEach((_, index) => files.set(`/ws/f${String(index)}.ts`, text('old\n')));
      changed();
      await flush(400);
      for (const id of ids) {
        expect(held.state(id), id).toEqual(live.has(id) ? none : { ...none, unknown: [0] });
      }
    });
  });

  describe('a baseline is the state at the ask, not at the first read (review 1 of #371)', () => {
    it('a pending edit that is not held becomes held after the user changed the file: not checkable', async () => {
      const edit = request('per_1', [{ file: 'a.ts', patch: patchOf('a.ts', MIDDLE) }]);
      const { held, files, changed, unheld, reads } = setup([edit], { unheld: ['per_1'] });
      files.set('/ws/a.ts', text(FILE));
      changed();
      await flush();
      // Not held (a normal permission card): nothing is read, nothing is tracked.
      expect(held.state('per_1')).toBeUndefined();
      expect(reads).toEqual([]);
      // The user saves a change that keeps the patch applying, then switches to "per change".
      files.set('/ws/a.ts', text(EDITED));
      unheld.delete('per_1');
      changed();
      await flush();
      expect(held.state('per_1')).toEqual({ ...none, unknown: [0] });
      expect(await held.check(edit)).toEqual({ risky: [0], changed: [], lossy: [], untracked: 0 });
    });

    it('held, not held for one store change, held again: the first baseline stays', async () => {
      const edit = request('per_1', [
        { file: 'a.ts', patch: patchOf('a.ts', MIDDLE) },
        { file: 'b.ts', patch: patchOf('b.ts', MIDDLE) },
      ]);
      const { held, files, changed, unheld } = setup([edit]);
      files.set('/ws/a.ts', text(FILE));
      files.set('/ws/b.ts', text(FILE));
      changed();
      await flush();
      expect(held.state('per_1')).toEqual(none);
      // Another client switches the mode away and back; a.ts changes in between.
      unheld.add('per_1');
      changed();
      await flush();
      expect(held.state('per_1')).toEqual(none);
      files.set('/ws/a.ts', text(EDITED));
      unheld.delete('per_1');
      changed();
      await flush();
      // No new baseline from the changed text: the old one still compares.
      await held.refresh();
      expect(held.state('per_1')).toEqual({ ...none, changed: [0] });
      expect(await held.check(edit)).toEqual({ risky: [0], changed: [0], lossy: [], untracked: 0 });
    });

    it('a child whose inherited mode comes after its first ask: its files cannot be checked', async () => {
      const ask = request('per_child', ['a.ts', 'b.ts']);
      const { held, files, changed, unheld } = setup([ask], { unheld: ['per_child'] });
      files.set('/ws/a.ts', text('old\n'));
      files.set('/ws/b.ts', text('old\n'));
      changed();
      await flush();
      // The child's mode lands later; the files are as the agent saw them, but nobody knows that.
      unheld.delete('per_child');
      changed();
      await flush();
      expect(held.state('per_child')).toEqual({ ...none, unknown: [0, 1] });
    });

    it('a request that leaves the store and comes back is read without a baseline', async () => {
      const edit = request('per_1', ['a.ts']);
      const { held, files, changed, setPending, late } = setup([edit]);
      files.set('/ws/a.ts', text('old\n'));
      changed();
      await flush();
      expect(held.state('per_1')).toEqual(none);
      setPending([]);
      expect(held.state('per_1')).toBeUndefined();
      // The same ID is listed again by a resync: the store no longer counts it as live.
      late.add('per_1');
      setPending([edit]);
      await flush();
      expect(held.state('per_1')).toEqual({ ...none, unknown: [0] });
    });

    it('1,000 requests that are held one sync later: every one cannot be checked', async () => {
      const ids = Array.from({ length: 1000 }, (_, index) => `per_${String(index)}`);
      const requests = ids.map((id, index) => request(id, [`f${String(index)}.ts`]));
      const { held, files, changed, unheld } = setup(requests, { unheld: ids });
      ids.forEach((_, index) => files.set(`/ws/f${String(index)}.ts`, text('old\n')));
      changed();
      await flush();
      unheld.clear();
      changed();
      await flush(400);
      for (const id of ids) expect(held.state(id), id).toEqual({ ...none, unknown: [0] });
    });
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

  it('a session in a subfolder of a Git repository: relative paths are read against the session folder, `../x` is the file above it (#367)', async () => {
    // `probes-per-change` P1: OpenCode names every path relative to the session's folder (`file`,
    // `resources`), a file above it `../x`; its patch headers are absolute.
    for (const directory of ['/repo/pkg', '/repo/a/b/pkg']) {
      const above = `${directory.slice(0, directory.lastIndexOf('/'))}/pu.txt`;
      const spaced = 'dir with space/Äö ü ß 日本.txt';
      const long = `${'d'.repeat(100)}/${'e'.repeat(100)}/${'f'.repeat(54)}.txt`;
      const entries: Entry[] = [
        { file: 'pf.txt', patch: patchOf(`${directory}/pf.txt`) },
        { file: '../pu.txt', patch: patchOf(above) },
        { file: spaced, patch: patchOf(`${directory}/${spaced}`) },
        { file: long, patch: patchOf(`${directory}/${long}`) },
        move(`${directory}/pm.txt`, 'moved.txt'),
      ];
      const asked = request('per_1', entries);
      const { held, files, changed, reads } = setup([asked], { directory });
      for (const path of [
        `${directory}/pf.txt`,
        above,
        `${directory}/${spaced}`,
        `${directory}/${long}`,
        `${directory}/pm.txt`,
      ]) {
        files.set(path, text('old\n'));
      }
      files.set(`${directory}/moved.txt`, { state: 'missing' });
      changed();
      await flush();
      expect(held.state('per_1'), directory).toEqual(none);
      // The repository root's namesakes are never read.
      expect(
        reads.every((path) => path.startsWith(`${directory}/`) || path === above),
        directory,
      ).toBe(true);
      // A change of the file above the folder, and of the one in the folder, is seen.
      files.set(above, text('mine\n'));
      await held.refresh([above]);
      expect(held.state('per_1')?.changed, directory).toEqual([1]);
      files.set(`${directory}/${long}`, text('mine\n'));
      await held.refresh([`${directory}/${long}`]);
      expect(held.state('per_1')?.changed, directory).toEqual([1, 3]);
      expect(held.watches(above), directory).toBe(true);
      expect(held.watches(`${directory}/pm.txt`), directory).toBe(true);
    }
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
