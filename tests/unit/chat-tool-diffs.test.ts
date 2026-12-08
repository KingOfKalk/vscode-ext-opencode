// SPEC-CHAT-04, decision 8 of #16, probe P11 (#234): the diffs in the rows of `edit` and `patch`
// calls come from the call's own result (`metadata.files`), asked for lazily; `write`, a call
// without `metadata.files` and a cut one link to the answer's list. 0, 1, n and very large.
import { describe, expect, it } from 'vitest';
import { MAX_DIFF_LINES, MAX_VIEW_CHANGES } from '../../src/chat/protocol';
import { shownPath, toolDiff, toolFiles } from '../../src/chat/toolDiffs';
import { viewTool, viewToolFiles } from '../../src/chat/tools';
import type { ToolPart } from '../../src/store/model';
import { format } from './l10n-format';

const header = (file: string) => `Index: ${file}\n${'='.repeat(67)}\n--- ${file}\n+++ ${file}\n`;
const hunk = (at: number) => `@@ -${String(at)},1 +${String(at)},1 @@\n-old\n+new\n`;

const call = (name: string, metadata: unknown, extra: Partial<ToolPart> = {}): ToolPart => ({
  kind: 'tool',
  id: 'call_1',
  name,
  status: 'completed',
  state: 'done',
  input: { path: 'src/a.ts' },
  time: {},
  ...(metadata === undefined ? {} : { metadata: metadata as never }),
  ...extra,
});
const entry = (file: string, patch = header(file) + hunk(1), extra = {}) => ({
  file,
  status: 'modified',
  additions: 1,
  deletions: 1,
  patch,
  ...extra,
});

describe('the files of an edit or patch call (P11)', () => {
  it('lists the one file of an edit with its counts and patch', () => {
    const part = call('edit', { truncated: false, files: [entry('src/a.ts')] });
    expect(toolFiles(part)).toEqual([
      {
        path: 'src/a.ts',
        kind: 'modified',
        added: 1,
        removed: 1,
        patch: header('src/a.ts') + hunk(1),
      },
    ]);
    expect(viewToolFiles(part, undefined)).toEqual({
      files: [{ path: 'src/a.ts', kind: 'modified', added: 1, removed: 1 }],
      changed: { added: 1, removed: 1 },
    });
  });

  it('counts the lines of all hunks of a replaceAll (3 hunks) in the one file', () => {
    const patch = header('rep.txt') + hunk(1) + hunk(50) + hunk(100);
    const part = call(
      'edit',
      { truncated: false, files: [entry('rep.txt', patch, { additions: 3, deletions: 3 })] },
      { input: { path: 'rep.txt', replaceAll: true } },
    );
    expect(viewToolFiles(part, undefined)).toMatchObject({
      files: [{ path: 'rep.txt', added: 3, removed: 3 }],
      changed: { added: 3, removed: 3 },
    });
    expect(toolDiff(part, 0)).toEqual({ view: 'compact', patch });
  });

  it('lists a patch call of 3 files in order, with kinds, and the sum in the row', () => {
    const part = call(
      'patch',
      {
        truncated: false,
        files: [
          entry('p.txt'),
          entry('added.txt', undefined, { status: 'added', additions: 4, deletions: 0 }),
          entry('del.txt', undefined, { status: 'deleted', additions: 0, deletions: 7 }),
        ],
      },
      { input: { patchText: '*** Begin Patch\n*** End Patch' } },
    );
    expect(viewToolFiles(part, undefined)).toEqual({
      files: [
        { path: 'p.txt', kind: 'modified', added: 1, removed: 1 },
        { path: 'added.txt', kind: 'added', added: 4, removed: 0 },
        { path: 'del.txt', kind: 'deleted', added: 0, removed: 7 },
      ],
      changed: { added: 5, removed: 8 },
    });
    expect(toolDiff(part, 2)).toMatchObject({
      view: 'compact',
      patch: header('del.txt') + hunk(1),
    });
  });

  it('lists 1,000 files and counts the ones past the limit of a message (1,200)', () => {
    const files = (count: number) =>
      Array.from({ length: count }, (_, index) => entry(`dir/f${String(index)}.ts`));
    const thousand = viewToolFiles(call('patch', { files: files(1000) }), undefined);
    expect(thousand.files).toHaveLength(MAX_VIEW_CHANGES);
    expect(thousand.moreFiles).toBeUndefined();
    expect(thousand.changed).toEqual({ added: 1000, removed: 1000 });
    const more = viewToolFiles(call('patch', { files: files(1200) }), undefined);
    expect(more.files).toHaveLength(MAX_VIEW_CHANGES);
    expect(more.moreFiles).toBe(200);
    // The sums cover every file, also those past the list.
    expect(more.changed).toEqual({ added: 1200, removed: 1200 });
    // An index past the list is gone, whatever the call holds.
    expect(toolDiff(call('patch', { files: files(1200) }), MAX_VIEW_CHANGES)).toEqual({
      view: 'compact',
      reason: 'gone',
    });
  });

  it('cuts the patch of a 50,000-line file like any diff (5,000 lines)', () => {
    const lines = Array.from({ length: 50_000 }, (_, index) => `+line ${String(index)}`);
    const patch = `${header('huge.txt')}@@ -0,0 +1,50000 @@\n${lines.join('\n')}\n`;
    const answer = toolDiff(call('edit', { files: [entry('huge.txt', patch)] }), 0);
    expect(answer.reason).toBeUndefined();
    expect(answer.patch?.split('\n')).toHaveLength(MAX_DIFF_LINES + 1);
    // 4 header lines and the hunk header are lines too.
    expect(answer.moreLines).toBe(50_000 + 5 - MAX_DIFF_LINES);
  });

  it('answers gone for no call, a call without a diff of its own, and an index it has not', () => {
    const part = call('edit', { files: [entry('a.ts')] });
    expect(toolDiff(undefined, 0)).toEqual({ view: 'compact', reason: 'gone' });
    expect(toolDiff(part, 1)).toEqual({ view: 'compact', reason: 'gone' });
    expect(toolDiff(part, -1)).toEqual({ view: 'compact', reason: 'gone' });
    expect(toolDiff(call('write', { truncated: false }), 0).reason).toBe('gone');
    expect(toolDiff(call('shell', { files: [entry('a.ts')] }), 0).reason).toBe('gone');
  });

  it('has no diff of its own for a write, an edit without metadata.files, a cut one and one that did not complete: a link instead, where there is a path', () => {
    expect(viewToolFiles(call('write', { truncated: false }), undefined)).toEqual({ reveal: true });
    expect(viewToolFiles(call('edit', { truncated: false }), undefined)).toEqual({ reveal: true });
    expect(viewToolFiles(call('edit', undefined), undefined)).toEqual({ reveal: true });
    expect(viewToolFiles(call('edit', { files: [] }), undefined)).toEqual({ reveal: true });
    expect(
      viewToolFiles(call('edit', { truncated: true, files: [entry('a.ts')] }), undefined),
    ).toEqual({ reveal: true });
    // A file entry without a patch is no diff.
    expect(viewToolFiles(call('edit', { files: [{ file: 'a.ts' }] }), undefined)).toEqual({
      reveal: true,
    });
    // No path to map: no link. Not completed: nothing yet.
    expect(viewToolFiles(call('write', {}, { input: {} }), undefined)).toEqual({});
    expect(viewToolFiles(call('edit', {}, { status: 'running' }), undefined)).toEqual({});
    expect(viewToolFiles(call('edit', {}, { status: 'error' }), undefined)).toEqual({});
    // Other tools have neither.
    expect(viewToolFiles(call('read', { files: [entry('a.ts')] }), undefined)).toEqual({});
    expect(viewToolFiles(call('shell', { truncated: false }), undefined)).toEqual({});
  });

  it('puts the fields on the view of the call, and none on the view of a call without them', () => {
    const view = viewTool(
      call('edit', { files: [entry('/work/src/a.ts')] }),
      format,
      undefined,
      'msg_1',
      '/work',
    );
    expect(view.files).toEqual([{ path: 'src/a.ts', kind: 'modified', added: 1, removed: 1 }]);
    expect(view.changed).toEqual({ added: 1, removed: 1 });
    expect(view.reveal).toBeUndefined();
    const read = viewTool(call('read', {}), format);
    expect(read).not.toHaveProperty('files');
    expect(read).not.toHaveProperty('reveal');
  });

  it('tolerates a result it does not understand: not a record, a files list that is no list, bad counts', () => {
    for (const metadata of [null, 'x', 5, [], { files: 'x' }, { files: [null, 1, 'a'] }]) {
      expect(toolFiles(call('edit', metadata))).toBeUndefined();
    }
    const odd = call('edit', {
      files: [entry('a.ts', undefined, { additions: -3, deletions: 'x', status: 'moved' })],
    });
    expect(toolFiles(odd)?.[0]).toMatchObject({ kind: 'modified', added: 0, removed: 0 });
  });
});

describe('the path a row shows', () => {
  it('is relative to the session folder, with slashes, and stays as it is outside it', () => {
    expect(shownPath('/work', 'src/a.ts')).toBe('src/a.ts');
    expect(shownPath('/work', '/work/src/a.ts')).toBe('src/a.ts');
    expect(shownPath('/work', '/work/../etc/passwd')).toBe('/work/../etc/passwd');
    expect(shownPath('/work', '/other/a.ts')).toBe('/other/a.ts');
    expect(shownPath('/work', '../a.ts')).toBe('../a.ts');
    expect(shownPath(undefined, '/work/a.ts')).toBe('/work/a.ts');
    expect(shownPath('', 'a.ts')).toBe('a.ts');
    // A path that is the folder itself has no relative form.
    expect(shownPath('/work', '/work')).toBe('/work');
  });
});
