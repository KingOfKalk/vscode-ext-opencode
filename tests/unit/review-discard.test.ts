// SPEC-CHG-05, FR-CHG-03, FR-CHG-15.2 (#233): Accept and Discard per file. What a discard writes
// (`planDiscard`: only from OpenCode's whole-file patch, refused where Revert must do it), the one
// edit over the lines that differ (`lineEdit`), the note to the agent (`discardNote`), and the
// order of `ReviewActions`: idle only, the file looked up and read again right before the write, one
// note and one metadata write per burst, Undo. A fake file system and fake dialogs; a real
// `ReviewStates` with a real `MetadataWriter` for the write count.
import { describe, expect, it, vi } from 'vitest';
import type { ApiEvent } from '../../src/api/events';
import type { Json } from '../../src/api/json';
import { MetadataWriter } from '../../src/permissions/modes';
import {
  DISCARD_LIMITS,
  type DiscardFiles,
  type DiscardSource,
  type DiskFile,
  discardNote,
  lineEdit,
  MAX_NOTE_PATHS,
  mixedLineEnds,
  outOfFile,
  planDiscard,
  ReviewActions,
  type Step,
  type WriteOutcome,
} from '../../src/review/discard';
import {
  type Change,
  type ChangePatches,
  COALESCE_MS,
  maxTextBytes,
  ReviewManager,
} from '../../src/review/manager';
import { type ReviewState, ReviewStates } from '../../src/review/states';
import { SessionStore } from '../../src/store/store';

// Patches as OpenCode's whole-file read has them (git's headers, one hunk with every line).

/** The lines of a text, each with its line break (the last may have none). */
function tokens(text: string): string[] {
  const found = text.match(/[^\n]*\n|[^\n]+$/g);
  return found ?? [];
}

/** One line of a hunk: its mark, its text without `\n`, and git's marker if it has no line break. */
function hunkLine(mark: string, token: string): string {
  return token.endsWith('\n')
    ? `${mark}${token.slice(0, -1)}\n`
    : `${mark}${token}\n\\ No newline at end of file\n`;
}

/**
 * A full-context git patch of `before` to `after` (null: no file): lines of equal count compared
 * one by one, else the common start and end kept and the middle replaced.
 */
function gitPatch(path: string, before: string | null, after: string | null, mode = '100644') {
  const old = before === null ? [] : tokens(before);
  const next = after === null ? [] : tokens(after);
  const head = [`diff --git a/${path} b/${path}`];
  if (before === null) head.push(`new file mode ${mode}`);
  if (after === null) head.push(`deleted file mode ${mode}`);
  head.push(before === null ? '--- /dev/null' : `--- a/${path}`);
  head.push(after === null ? '+++ /dev/null' : `+++ b/${path}`);
  if (old.length === 0 && next.length === 0) return `${head.join('\n')}\n`;
  const body: string[] = [];
  if (old.length === next.length) {
    let removed: string[] = [];
    let added: string[] = [];
    const flush = () => {
      body.push(...removed, ...added);
      removed = [];
      added = [];
    };
    old.forEach((line, index) => {
      const other = next[index] ?? '';
      if (line === other) {
        flush();
        body.push(hunkLine(' ', line));
      } else {
        removed.push(hunkLine('-', line));
        added.push(hunkLine('+', other));
      }
    });
    flush();
  } else {
    let start = 0;
    while (start < old.length && start < next.length && old[start] === next[start]) start++;
    let end = 0;
    while (
      end < old.length - start &&
      end < next.length - start &&
      old[old.length - 1 - end] === next[next.length - 1 - end]
    ) {
      end++;
    }
    for (const line of old.slice(0, start)) body.push(hunkLine(' ', line));
    for (const line of old.slice(start, old.length - end)) body.push(hunkLine('-', line));
    for (const line of next.slice(start, next.length - end)) body.push(hunkLine('+', line));
    for (const line of old.slice(old.length - end)) body.push(hunkLine(' ', line));
  }
  const range = (count: number) => (count === 0 ? '0,0' : `1,${String(count)}`);
  return `${head.join('\n')}\n@@ -${range(old.length)} +${range(next.length)} @@\n${body.join('')}`;
}

/** The patches of one change as the review manager gives them (`patches`). */
function patchesOf(
  path: string,
  before: string | null,
  after: string | null,
  extra: Partial<Change> = {},
  mode?: string,
): ChangePatches {
  const kind = before === null ? 'added' : after === null ? 'deleted' : 'modified';
  const change: Change = {
    path,
    kind,
    added: 1,
    removed: 1,
    binary: false,
    truncated: false,
    ...extra,
  };
  return {
    change,
    whole: {
      file: path,
      status: kind,
      additions: 1,
      deletions: 1,
      patch: gitPatch(path, before, after, mode),
    },
    final: true,
  };
}

const text = (value: string, dirty = false): DiskFile => ({ state: 'text', text: value, dirty });
const MISSING: DiskFile = { state: 'missing' };
const lines = (n: number, name = 'line') =>
  Array.from({ length: n }, (_, index) => `${name} ${String(index + 1)}\n`);

describe('planDiscard: what a discard writes (SPEC-CHG-05)', () => {
  it('modified, 1 hunk: the change comes out, the rest of the file stays', () => {
    const before = lines(10).join('');
    const after = before.replace('line 5\n', 'agent 5\n');
    const user = after.replace('line 1\n', 'mine 1\n');
    const plan = planDiscard(patchesOf('a.ts', before, after), text(user));
    expect(plan).toEqual({
      kind: 'clean',
      step: { kind: 'edit', expected: user, text: user.replace('agent 5\n', 'line 5\n') },
    });
  });

  it('modified, 200 hunks: each comes out', () => {
    const old = lines(2_000);
    const next = old.map((line, index) => (index % 10 === 5 ? `agent ${String(index)}\n` : line));
    const plan = planDiscard(patchesOf('a.ts', old.join(''), next.join('')), text(next.join('')));
    expect(plan).toEqual({
      kind: 'clean',
      step: { kind: 'edit', expected: next.join(''), text: old.join('') },
    });
  });

  it('modified, a 50,000-line file with one change: done well within a second', () => {
    const old = lines(50_000);
    const next = [...old];
    next[25_000] = 'agent\n';
    const started = Date.now();
    const plan = planDiscard(patchesOf('a.ts', old.join(''), next.join('')), text(next.join('')));
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(plan.kind === 'clean' && plan.step?.kind === 'edit' && plan.step.text).toBe(
      old.join(''),
    );
  });

  it('an empty file: modified to text and back; an empty added file is deleted; an empty deleted file comes back', () => {
    expect(planDiscard(patchesOf('a.ts', '', 'x\n'), text('x\n'))).toEqual({
      kind: 'clean',
      step: { kind: 'edit', expected: 'x\n', text: '' },
    });
    expect(planDiscard(patchesOf('e.ts', null, ''), text(''))).toEqual({
      kind: 'clean',
      step: { kind: 'delete', expected: '' },
    });
    expect(planDiscard(patchesOf('e.ts', '', null), MISSING)).toEqual({
      kind: 'clean',
      step: { kind: 'create', text: '' },
    });
  });

  it('a conflict (the user changed the agent\'s line): asks, and restores the whole "before" side', () => {
    const before = lines(10).join('');
    const after = before.replace('line 5\n', 'agent 5\n');
    const user = after.replace('agent 5\n', 'mine 5\n');
    expect(planDiscard(patchesOf('a.ts', before, after), text(user))).toEqual({
      kind: 'conflict',
      step: { kind: 'edit', expected: user, text: before },
    });
  });

  it('an ambiguous match (the lines moved and are there twice): a conflict, never a guess', () => {
    const old = lines(9);
    const next = [...old];
    next[4] = 'agent\n';
    const user = ['mine\n', ...next, ...next].join('');
    const plan = planDiscard(patchesOf('a.ts', old.join(''), next.join('')), text(user));
    expect(plan.kind).toBe('conflict');
  });

  it('unsaved changes in an editor: blocked', () => {
    const plan = planDiscard(patchesOf('a.ts', 'a\n', 'b\n'), text('b\n', true));
    expect(plan).toEqual({ kind: 'refused', reason: 'unsaved' });
  });

  it('a modified file deleted in between: asks, and creates it with its "before" side', () => {
    expect(planDiscard(patchesOf('a.ts', 'a\n', 'b\n'), MISSING)).toEqual({
      kind: 'conflict',
      step: { kind: 'create', text: 'a\n' },
    });
  });

  it("a symbolic link, in git's real formats: a new, a deleted and a retargeted link (`index a..b 120000`), or a link on disk, goes to Revert", () => {
    const link = patchesOf('l', null, 'target', {}, '120000');
    expect(link.whole?.patch).toContain('new file mode 120000');
    expect(planDiscard(link, text('target'))).toEqual({ kind: 'refused', reason: 'useRevert' });
    const gone = patchesOf('l', 'target', null, {}, '120000');
    expect(gone.whole?.patch).toContain('deleted file mode 120000');
    expect(planDiscard(gone, MISSING)).toEqual({ kind: 'refused', reason: 'useRevert' });
    // git diff of a link whose target changed: no mode line, only the index line's mode.
    const retargeted = patchesOf('l', 'old-target', 'new-target');
    retargeted.whole = {
      ...retargeted.whole!,
      patch: retargeted.whole!.patch.replace('--- a/l', 'index 1a2b3c4..5d6e7f8 120000\n--- a/l'),
    };
    expect(retargeted.whole.patch).toMatch(/^index 1a2b3c4\.\.5d6e7f8 120000$/m);
    expect(planDiscard(retargeted, text('new-target'))).toEqual({
      kind: 'refused',
      reason: 'useRevert',
    });
    // A regular file's index line is no link.
    const plain = patchesOf('a.ts', 'a\n', 'b\n');
    plain.whole = {
      ...plain.whole!,
      patch: plain.whole!.patch.replace('--- a/a.ts', 'index 1a2b3c4..5d6e7f8 100644\n--- a/a.ts'),
    };
    expect(planDiscard(plain, text('b\n')).kind).toBe('clean');
    expect(planDiscard(patchesOf('a.ts', 'a\n', 'b\n'), { state: 'link' })).toEqual({
      kind: 'refused',
      reason: 'useRevert',
    });
  });

  it("a BOM the discard would add or drop goes to Revert (the editor keeps the file's own); one kept is fine", () => {
    const bom = '\uFEFF';
    expect(planDiscard(patchesOf('a.ts', `${bom}a\n`, 'b\n'), text('b\n'))).toEqual({
      kind: 'refused',
      reason: 'useRevert',
    });
    expect(planDiscard(patchesOf('a.ts', 'a\n', `${bom}b\n`), text(`${bom}b\n`))).toEqual({
      kind: 'refused',
      reason: 'useRevert',
    });
    expect(planDiscard(patchesOf('a.ts', `${bom}a\n`, `${bom}b\n`), text(`${bom}b\n`))).toEqual({
      kind: 'clean',
      step: { kind: 'edit', expected: `${bom}b\n`, text: `${bom}a\n` },
    });
  });

  it("a patch of another path or a rename goes to Revert: only the change's own file is written", () => {
    const other = patchesOf('a.ts', 'a\n', 'b\n');
    other.change = { ...other.change, path: 'b.ts' };
    expect(planDiscard(other, text('b\n'))).toEqual({ kind: 'refused', reason: 'useRevert' });
    const renamed = patchesOf('new.ts', 'a\n', 'b\n');
    renamed.whole = {
      ...renamed.whole!,
      patch: renamed
        .whole!.patch.replace(
          'diff --git a/new.ts b/new.ts',
          'diff --git a/old.ts b/new.ts\nsimilarity index 50%\nrename from old.ts\nrename to new.ts',
        )
        .replace('--- a/new.ts', '--- a/old.ts'),
    };
    expect(planDiscard(renamed, text('b\n'))).toEqual({ kind: 'refused', reason: 'useRevert' });
  });

  it("git's permission bits: a deleted executable comes back executable; an added one is deleted with its bits kept for Undo; 0o644 needs none", () => {
    expect(planDiscard(patchesOf('run.sh', 'echo\n', null, {}, '100755'), MISSING)).toEqual({
      kind: 'clean',
      step: { kind: 'create', text: 'echo\n', mode: 0o755 },
    });
    expect(planDiscard(patchesOf('run.sh', null, 'echo\n', {}, '100755'), text('echo\n'))).toEqual({
      kind: 'clean',
      step: { kind: 'delete', expected: 'echo\n', mode: 0o755 },
    });
    expect(planDiscard(patchesOf('a.ts', 'a\n', null), MISSING)).toEqual({
      kind: 'clean',
      step: { kind: 'create', text: 'a\n' },
    });
  });

  it("git's permission bits of a modified file (review 2): recreated with them (`index … 100755`); a content and mode change takes out both", () => {
    const indexed = patchesOf('run.sh', 'echo a\n', 'echo b\n');
    if (!indexed.whole) throw new Error('no patch');
    indexed.whole.patch = indexed.whole.patch.replace(
      'diff --git a/run.sh b/run.sh\n',
      'diff --git a/run.sh b/run.sh\nindex 1234567..89abcde 100755\n',
    );
    expect(planDiscard(indexed, MISSING)).toEqual({
      kind: 'conflict',
      step: { kind: 'create', text: 'echo a\n', mode: 0o755 },
    });
    // The same mode before and after: an edit sets none.
    expect(planDiscard(indexed, text('echo b\n'))).toEqual({
      kind: 'clean',
      step: { kind: 'edit', expected: 'echo b\n', text: 'echo a\n' },
    });
    const both = patchesOf('run.sh', 'echo a\n', 'echo b\n');
    if (!both.whole) throw new Error('no patch');
    both.whole.patch = both.whole.patch.replace(
      'diff --git a/run.sh b/run.sh\n',
      'diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\nindex 1234567..89abcde\n',
    );
    expect(planDiscard(both, text('echo b\n'))).toEqual({
      kind: 'clean',
      step: { kind: 'edit', expected: 'echo b\n', text: 'echo a\n', mode: 0o644, undoMode: 0o755 },
    });
    // Its conflict restore takes out the mode change too; recreated, 0o644 needs none.
    expect(planDiscard(both, text('mine\n'))).toEqual({
      kind: 'conflict',
      step: { kind: 'edit', expected: 'mine\n', text: 'echo a\n', mode: 0o644, undoMode: 0o755 },
    });
    expect(planDiscard(both, MISSING)).toEqual({
      kind: 'conflict',
      step: { kind: 'create', text: 'echo a\n' },
    });
  });

  it('a file that already holds the content before the change: no question, nothing to write', () => {
    // A modified file the user already put back by hand.
    expect(planDiscard(patchesOf('a.ts', 'a\n', 'b\n'), text('a\n'))).toEqual({ kind: 'clean' });
    // A deleted file that exists again with its old content.
    expect(planDiscard(patchesOf('a.ts', 'a\n', null), text('a\n'))).toEqual({ kind: 'clean' });
  });

  it('a mode-only change has nothing to restore: Revert', () => {
    const patches = patchesOf('a.sh', 'x\n', 'x\n', { added: 0, removed: 0 });
    patches.whole = {
      file: 'a.sh',
      status: 'modified',
      additions: 0,
      deletions: 0,
      patch: 'diff --git a/a.sh b/a.sh\nold mode 100644\nnew mode 100755\n',
    };
    expect(planDiscard(patches, text('x\n'))).toEqual({ kind: 'refused', reason: 'useRevert' });
  });

  it('mixed line endings, now or after the discard: Revert (the editor would make them one)', () => {
    expect(mixedLineEnds('a\nb\r\n')).toBe(true);
    expect(mixedLineEnds('a\rb')).toBe(true);
    expect(mixedLineEnds('a\r\nb\r\n')).toBe(false);
    const now = 'a\r\nb\nc\n';
    expect(planDiscard(patchesOf('a.ts', 'a\r\nx\nc\n', now), text(now))).toEqual({
      kind: 'refused',
      reason: 'useRevert',
    });
    // The agent turned CRLF into LF: the editor of the LF file cannot write CRLF back.
    expect(planDiscard(patchesOf('a.ts', 'a\r\nb\r\n', 'a\nb\n'), text('a\nb\n'))).toEqual({
      kind: 'refused',
      reason: 'useRevert',
    });
  });

  it('CRLF and a BOM stay', () => {
    const before = '\uFEFFone\r\ntwo\r\nthree\r\n';
    const after = '\uFEFFone\r\nTWO\r\nthree\r\n';
    expect(planDiscard(patchesOf('a.ts', before, after), text(after))).toEqual({
      kind: 'clean',
      step: { kind: 'edit', expected: after, text: before },
    });
    const first = '\uFEFFagent\r\ntwo\r\n';
    expect(planDiscard(patchesOf('a.ts', '\uFEFFone\r\ntwo\r\n', first), text(first))).toEqual({
      kind: 'clean',
      step: { kind: 'edit', expected: first, text: '\uFEFFone\r\ntwo\r\n' },
    });
  });

  it("an added file: deleted only while it holds just the agent's lines; typed into: left alone; gone: nothing to write", () => {
    const patches = patchesOf('new.ts', null, 'a\nb\n');
    expect(planDiscard(patches, text('a\nb\n'))).toEqual({
      kind: 'clean',
      step: { kind: 'delete', expected: 'a\nb\n' },
    });
    expect(planDiscard(patches, text('a\nb\nmine\n'))).toEqual({
      kind: 'refused',
      reason: 'changedSince',
    });
    expect(planDiscard(patches, text('mine\na\nb\n'))).toEqual({
      kind: 'refused',
      reason: 'changedSince',
    });
    expect(planDiscard(patches, MISSING)).toEqual({ kind: 'clean' });
  });

  it('an added file whose patch is not `isNew` (no git header) is never deleted', () => {
    const patches = patchesOf('new.ts', null, 'a\n');
    patches.whole = {
      ...patches.whole!,
      patch: patches.whole!.patch.replace('new file mode 100644\n--- /dev/null', '--- a/new.ts'),
    };
    expect(planDiscard(patches, text('a\n'))).toEqual({ kind: 'refused', reason: 'useRevert' });
  });

  it('a deleted file comes back from its "before" side; one that exists again asks first', () => {
    const patches = patchesOf('gone.ts', 'x\ny\n', null);
    expect(planDiscard(patches, MISSING)).toEqual({
      kind: 'clean',
      step: { kind: 'create', text: 'x\ny\n' },
    });
    expect(planDiscard(patches, text('mine\n'))).toEqual({
      kind: 'conflict',
      step: { kind: 'edit', expected: 'mine\n', text: 'x\ny\n' },
    });
  });

  it('binary, truncated, no "before" side, no whole-file read: Revert', () => {
    const plain = patchesOf('a.ts', 'a\n', 'b\n');
    for (const extra of [{ binary: true }, { truncated: true }, { noBefore: true as const }]) {
      expect(
        planDiscard({ ...plain, change: { ...plain.change, ...extra } }, text('b\n')),
        JSON.stringify(extra),
      ).toEqual({ kind: 'refused', reason: 'useRevert' });
    }
    const noWhole: ChangePatches = { change: plain.change, final: true };
    expect(planDiscard(noWhole, text('b\n'))).toEqual({ kind: 'refused', reason: 'useRevert' });
  });

  it('a file that is no UTF-8 text now, a lossy "before" side, a patch that does not parse: Revert', () => {
    const plain = patchesOf('a.ts', 'a\n', 'b\n');
    expect(planDiscard(plain, text('b\uFFFD\n'))).toEqual({ kind: 'refused', reason: 'useRevert' });
    expect(planDiscard(plain, text('b\0\n'))).toEqual({ kind: 'refused', reason: 'useRevert' });
    expect(planDiscard(patchesOf('g.ts', 'a\uFFFD\n', null), MISSING)).toEqual({
      kind: 'refused',
      reason: 'useRevert',
    });
    expect(
      planDiscard({ ...plain, whole: { ...plain.whole!, patch: '@@ -1 +1 @@\n' } }, text('b\n')),
    ).toEqual({ kind: 'refused', reason: 'useRevert' });
    expect(planDiscard(plain, { state: 'unreadable' })).toEqual({
      kind: 'refused',
      reason: 'useRevert',
    });
  });
});

describe('lineEdit: one edit over the lines that differ', () => {
  it('equal texts: none; one line; the first; the last without a line break; CRLF; all of it', () => {
    expect(lineEdit('a\nb\n', 'a\nb\n')).toBeUndefined();
    expect(lineEdit('a\nb\nc\n', 'a\nX\nc\n')).toEqual({ start: 2, end: 4, insert: 'X\n' });
    expect(lineEdit('a\nb\n', 'X\nb\n')).toEqual({ start: 0, end: 2, insert: 'X\n' });
    expect(lineEdit('a\nb', 'a\nbc')).toEqual({ start: 2, end: 3, insert: 'bc' });
    expect(lineEdit('a\r\nb\r\n', 'a\r\nX\r\n')).toEqual({ start: 3, end: 6, insert: 'X\r\n' });
    expect(lineEdit('a\nb\n', '')).toEqual({ start: 0, end: 4, insert: '' });
    expect(lineEdit('', 'a\n')).toEqual({ start: 0, end: 0, insert: 'a\n' });
  });

  it('applied, it gives the new text: 200 changes in 2,000 lines are one edit', () => {
    const from = lines(2_000).join('');
    const to = lines(2_000)
      .map((line, index) => (index % 10 === 3 ? 'x\n' : line))
      .join('');
    const edit = lineEdit(from, to);
    expect(edit).toBeDefined();
    if (!edit) return;
    expect(from.slice(0, edit.start) + edit.insert + from.slice(edit.end)).toBe(to);
    // Inserting a line equal to its neighbour stays on line starts.
    const twice = lineEdit('a\nb\n', 'a\nb\nb\n');
    expect(twice).toEqual({ start: 4, end: 4, insert: 'b\n' });
  });
});

describe('discardNote: one note per burst', () => {
  it('0 paths: none; 1: names it; 30: all; 1,000: 50, then "and 950 more"', () => {
    expect(discardNote([])).toBeUndefined();
    expect(discardNote(['src/a.ts'])).toBe(
      'The user discarded your changes to "src/a.ts"; the file is back to its content before your change.',
    );
    const thirty = Array.from({ length: 30 }, (_, index) => `f${String(index)}.ts`);
    const note30 = discardNote(thirty) ?? '';
    expect(note30).toContain('30 files');
    for (const path of thirty) expect(note30).toContain(`"${path}"`);
    expect(note30).not.toContain('more');
    const thousand = Array.from({ length: 1_000 }, (_, index) => `f${String(index)}.ts`);
    const note = discardNote(thousand) ?? '';
    expect(note).toContain('1000 files');
    expect(note).toContain(`"f${String(MAX_NOTE_PATHS - 1)}.ts" and 950 more`);
    expect(note).not.toContain(`"f${String(MAX_NOTE_PATHS)}.ts"`);
  });

  it('later turns taken out with a restore (review 2): named after the discarded files', () => {
    expect(discardNote(['f.ts'], [], ['f.ts'])).toBe(
      'The user discarded your changes to "f.ts"; the file is back to its content before your change. This also took out your changes to "f.ts" from later messages.',
    );
    expect(discardNote(['f.ts'], ['f.ts'], ['f.ts'])).toContain(
      'from later messages. Saving changed "f.ts" again',
    );
  });

  it('a path with a line break or a quote stays one quoted path', () => {
    const note = discardNote(['a"b.ts', 'c\nd.ts']) ?? '';
    expect(note).toContain('"a\\"b.ts"');
    expect(note).toContain('"c\\nd.ts"');
    expect(note).not.toContain('c\nd');
  });
});

// ReviewActions

const t = (message: string, ...args: (string | number)[]) =>
  message.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));

/** A file system of paths under `/ws` (the Git root and the workspace folder). */
class FakeFiles implements DiscardFiles {
  disk = new Map<string, string>();
  dirty = new Set<string>();
  links = new Set<string>();
  writes: { file: string; step: Step }[] = [];
  reads: string[] = [];
  /** Changes the file after its first read (another writer between the plan and the write). */
  afterRead?: (file: string, reads: number) => void;
  outcome?: WriteOutcome;
  /** Paths the lookup refuses (outside the workspace, a link out of it). */
  outside = new Set<string>();
  resolved: string[] = [];

  root() {
    return Promise.resolve('/ws');
  }
  resolver() {
    return Promise.resolve((path: string) => {
      this.resolved.push(path);
      return Promise.resolve(
        this.outside.has(path)
          ? undefined
          : { file: `/ws/${path}`, exists: this.disk.has(`/ws/${path}`) },
      );
    });
  }
  read(file: string): Promise<DiskFile> {
    this.reads.push(file);
    const now: DiskFile = this.links.has(file)
      ? { state: 'link' }
      : this.disk.has(file)
        ? { state: 'text', text: this.disk.get(file) ?? '', dirty: this.dirty.has(file) }
        : { state: 'missing' };
    this.afterRead?.(file, this.reads.filter((each) => each === file).length);
    return Promise.resolve(now);
  }
  /** A save participant (format on save): what an edit's save makes of its text (`altered`). */
  formatter?: (text: string) => string;

  write(file: string, step: Step): Promise<WriteOutcome> {
    this.writes.push({ file, step });
    if (this.outcome) return Promise.resolve(this.outcome);
    // As the host: only while the file is what the step expects; never over a file.
    if (step.kind === 'create' ? this.disk.has(file) : this.disk.get(file) !== step.expected) {
      return Promise.resolve('changed');
    }
    if (step.kind === 'delete') {
      this.disk.delete(file);
    } else if (step.kind === 'edit' && this.formatter) {
      this.disk.set(file, this.formatter(step.text));
      return Promise.resolve('altered');
    } else {
      this.disk.set(file, step.text);
    }
    return Promise.resolve('done');
  }
}

class FakeUi {
  warnings: string[] = [];
  confirms: string[] = [];
  /** The modal's detail text, per question. */
  details: string[] = [];
  confirmAnswer = true;
  infos: { message: string; actions: string[]; answer(action: string | undefined): void }[] = [];
  confirm(message: string, detail: string) {
    this.confirms.push(message);
    this.details.push(detail);
    return Promise.resolve(this.confirmAnswer);
  }
  info(message: string, ...actions: string[]) {
    return new Promise<string | undefined>((resolve) => {
      this.infos.push({ message, actions, answer: resolve });
    });
  }
  warn(message: string) {
    this.warnings.push(message);
  }
}

interface Setup {
  actions: ReviewActions;
  files: FakeFiles;
  ui: FakeUi;
  notes: { sessionID: string; body: { text: string; resume: boolean } }[];
  states: { turn: string; files: Map<string, ReviewState> }[];
  stateOf: Map<string, ReviewState>;
  patches: Map<string, ChangePatches>;
  busy: { value: boolean };
  connected: { value: boolean };
  noteFails: { value: boolean };
  running: Set<string>;
  /** The session's messages and its staged revert (Undo's check that nothing happened since). */
  messages: { id: string }[];
  revert: { value?: { messageID: string } };
  /** The session of a turn other than `ses_a`'s (#303: a subagent's), and the state writes by session. */
  turnSessions: Map<string, string>;
  stateWrites: { sessionID: string; turn: string }[];
  /** The parent of a session (#303, review 1 M7), and the sessions whose tree works. */
  parents: Map<string, string>;
  busyTrees: Set<string>;
}

function setup(): Setup {
  const files = new FakeFiles();
  const ui = new FakeUi();
  const notes: Setup['notes'] = [];
  const states: Setup['states'] = [];
  const stateOf = new Map<string, ReviewState>();
  const patches = new Map<string, ChangePatches>();
  const busy = { value: false };
  const connected = { value: true };
  const noteFails = { value: false };
  const running = new Set<string>();
  const messages: { id: string }[] = [{ id: 'msg_u1' }, { id: 'msg_u2' }];
  const revert: Setup['revert'] = {};
  const turnSessions = new Map<string, string>();
  const stateWrites: Setup['stateWrites'] = [];
  const parents = new Map<string, string>();
  const busyTrees = new Set<string>();
  const sessionOf = (turn: string) => turnSessions.get(turn) ?? 'ses_a';
  const source: DiscardSource = {
    patches: (sessionID, turn, path) =>
      Promise.resolve(sessionOf(turn) === sessionID ? patches.get(`${turn} ${path}`) : undefined),
    setStates: (sessionID, turn, changed) => {
      stateWrites.push({ sessionID, turn });
      states.push({ turn, files: new Map(changed) });
      for (const [path, state] of changed) stateOf.set(`${turn} ${path}`, state);
      return Promise.resolve();
    },
    stateOf: (_sessionID, turn, path) => stateOf.get(`${turn} ${path}`) ?? 'unreviewed',
    running: (_sessionID, turn) => running.has(turn),
    // The turns after `turn` that changed `path`: those with patches of it (IDs ascend with time).
    laterTurns: (sessionID, turn, path) =>
      [...patches.keys()]
        .flatMap((key) => {
          const space = key.indexOf(' ');
          const each = key.slice(0, space);
          return each > turn && key.slice(space + 1) === path && sessionOf(each) === sessionID
            ? [each]
            : [];
        })
        .sort(),
  };
  const actions = new ReviewActions({
    source,
    store: {
      session: () => ({ directory: '/ws', ...(revert.value ? { revert: revert.value } : {}) }),
      messages: () => messages,
      treeBusy: (id) => busy.value || busyTrees.has(id),
      ancestry: (id) => {
        const chain = [id];
        for (let parent = parents.get(id); parent !== undefined; parent = parents.get(parent)) {
          chain.push(parent);
        }
        return chain;
      },
    },
    client: () =>
      connected.value
        ? {
            synthetic: (sessionID: string, body: { text: string; resume: boolean }) => {
              if (noteFails.value) return Promise.reject(new Error('down'));
              notes.push({ sessionID, body });
              return Promise.resolve({});
            },
          }
        : undefined,
    files,
    ui,
    log: { info: vi.fn(), debug: vi.fn(), warn: vi.fn() },
    t,
  });
  return {
    actions,
    files,
    ui,
    notes,
    states,
    stateOf,
    patches,
    busy,
    connected,
    noteFails,
    running,
    messages,
    revert,
    turnSessions,
    stateWrites,
    parents,
    busyTrees,
  };
}

/** A modified file `path` of turn `msg_u1`: on disk with the agent's version. */
function modified(s: Setup, path: string, turn = 'msg_u1'): void {
  s.patches.set(`${turn} ${path}`, patchesOf(path, 'old\n', 'agent\n'));
  s.files.disk.set(`/ws/${path}`, 'agent\n');
}

/** Lets the message's promise chain (Undo) run. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('ReviewActions.discard (SPEC-CHG-05)', () => {
  it('1 file: written, one note (resume false), the state, a message with Undo; Undo puts it back and tells the agent', async () => {
    const s = setup();
    modified(s, 'src/a.ts');
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'src/a.ts' }]);
    expect(s.files.disk.get('/ws/src/a.ts')).toBe('old\n');
    expect(s.notes).toEqual([
      {
        sessionID: 'ses_a',
        body: {
          text: 'The user discarded your changes to "src/a.ts"; the file is back to its content before your change.',
          resume: false,
        },
      },
    ]);
    expect(s.states).toEqual([{ turn: 'msg_u1', files: new Map([['src/a.ts', 'discarded']]) }]);
    expect(s.ui.confirms).toEqual([]);
    expect(s.ui.warnings).toEqual([]);
    expect(s.ui.infos.map((info) => [info.message, info.actions])).toEqual([
      ['Discarded the changes to a.ts. Undo, or Ctrl+Z in its editor, puts them back.', ['Undo']],
    ]);
    s.ui.infos[0]?.answer('Undo');
    await flush();
    expect(s.files.disk.get('/ws/src/a.ts')).toBe('agent\n');
    expect(s.stateOf.get('msg_u1 src/a.ts')).toBe('unreviewed');
    // One more note: the agent's version is back (review 1 of #279).
    expect(s.notes.map((note) => note.body)).toEqual([
      expect.anything(),
      {
        text: 'The user undid the discard of your changes to "src/a.ts"; the file has your change again.',
        resume: false,
      },
    ]);
  });

  it('a task row of the main session and a subagent (#303): newest first across sessions, a note and states for each; Undo puts both back', async () => {
    const s = setup();
    // The main session changed the file first, the subagent after it (a later message ID).
    s.turnSessions.set('msg_v1', 'ses_c1');
    s.patches.set('msg_u1 src/a.ts', patchesOf('src/a.ts', 'old\n', 'mid\n'));
    s.patches.set('msg_v1 src/a.ts', patchesOf('src/a.ts', 'mid\n', 'agent\n'));
    s.files.disk.set('/ws/src/a.ts', 'agent\n');
    await s.actions.discard('ses_a', [
      { turn: 'msg_u1', path: 'src/a.ts' },
      { session: 'ses_c1', turn: 'msg_v1', path: 'src/a.ts' },
    ]);
    expect(s.files.disk.get('/ws/src/a.ts')).toBe('old\n');
    // Planned in memory, the subagent's change first (each reverse apply met the text the one
    // before left), written in one step (review 1 of #303, B1).
    expect(s.files.writes.map((write) => write.step.kind)).toEqual(['edit']);
    expect(s.stateWrites).toEqual(
      expect.arrayContaining([
        { sessionID: 'ses_a', turn: 'msg_u1' },
        { sessionID: 'ses_c1', turn: 'msg_v1' },
      ]),
    );
    expect(s.stateWrites).toHaveLength(2);
    // Both agents hear of it, neither resumes.
    expect(s.notes.map((note) => [note.sessionID, note.body.resume])).toEqual([
      ['ses_a', false],
      ['ses_c1', false],
    ]);
    // The file counts once.
    expect(s.ui.infos[0]?.message).toBe(
      'Discarded the changes to a.ts. Undo, or Ctrl+Z in its editor, puts them back.',
    );
    s.ui.infos[0]?.answer('Undo');
    await flush();
    expect(s.files.disk.get('/ws/src/a.ts')).toBe('agent\n');
    expect(s.stateOf.get('msg_v1 src/a.ts')).toBe('unreviewed');
    expect(s.stateOf.get('msg_u1 src/a.ts')).toBe('unreviewed');
    expect(s.notes.slice(2).map((note) => note.sessionID)).toEqual(['ses_a', 'ses_c1']);
  });

  it("Discard all with a conflict in a subagent's change (#303): the file is not discarded, the others are", async () => {
    const s = setup();
    s.turnSessions.set('msg_v1', 'ses_c1');
    modified(s, 'src/a.ts');
    s.patches.set('msg_v1 src/b.ts', patchesOf('src/b.ts', 'old\n', 'agent\n'));
    // The user changed the subagent's line: a conflict, skipped.
    s.files.disk.set('/ws/src/b.ts', 'mine\n');
    await s.actions.discard(
      'ses_a',
      [
        { turn: 'msg_u1', path: 'src/a.ts' },
        { session: 'ses_c1', turn: 'msg_v1', path: 'src/b.ts' },
      ],
      { batch: { skipped: [] } },
    );
    expect(s.files.disk.get('/ws/src/a.ts')).toBe('old\n');
    expect(s.files.disk.get('/ws/src/b.ts')).toBe('mine\n');
    expect(s.ui.confirms).toEqual([]);
    expect(s.ui.infos[0]?.message).toBe(
      '1 file discarded, 1 not discarded: b.ts. Undo puts them back.',
    );
    // Only the main session's change was taken out: only its agent hears of it.
    expect(s.notes.map((note) => note.sessionID)).toEqual(['ses_a']);
  });

  describe('changes of the main session and its subagents to one file (#303, P8; review 2 M1)', () => {
    // The main session's diff holds a foreground subagent's write too: a → a r c for the main
    // session, a r → a r c for the subagent. Only one reverse can take `c` out; the main session's
    // reverse giving exactly its "before" side proves every source's change is out.
    const overlap = (s: Setup, rootTurn: string) => {
      s.turnSessions.set('msg_v1', 'ses_c1');
      s.patches.set(`${rootTurn} src/a.ts`, patchesOf('src/a.ts', 'a\n', 'a\nr\nc\n'));
      s.patches.set('msg_v1 src/a.ts', patchesOf('src/a.ts', 'a\nr\n', 'a\nr\nc\n'));
      s.files.disk.set('/ws/src/a.ts', 'a\nr\nc\n');
      return [
        { turn: rootTurn, path: 'src/a.ts' },
        { session: 'ses_c1', turn: 'msg_v1', path: 'src/a.ts' },
      ];
    };
    /** The file far from the hunks: 20 lines, `r` and `c` after the first. */
    const far = lines(20).join('');
    const farAfter = `line 1\nr\nc\n${lines(20).slice(1).join('')}`;
    const farChild = `line 1\nr\n${lines(20).slice(1).join('')}`;
    const OVERLAP =
      'a.ts is not discarded: the changes of the sessions of this task to it overlap.';

    // msg_u1 is older than the subagent's turn (it goes first), msg_w1 newer (the main session first).
    for (const rootTurn of ['msg_u1', 'msg_w1']) {
      const order = rootTurn === 'msg_u1' ? 'the subagent' : 'the main session';
      it(`row Discard, ${order} first: one write back to before the task, both discarded, both told; Undo puts all back`, async () => {
        const s = setup();
        const refs = overlap(s, rootTurn);
        await s.actions.discard('ses_a', refs);
        expect(s.files.disk.get('/ws/src/a.ts')).toBe('a\n');
        expect(s.files.writes.map((write) => write.step.kind)).toEqual(['edit']);
        expect(s.ui.confirms).toEqual([]);
        expect(s.ui.warnings).toEqual([]);
        expect(s.stateOf.get(`${rootTurn} src/a.ts`)).toBe('discarded');
        expect(s.stateOf.get('msg_v1 src/a.ts')).toBe('discarded');
        expect(s.notes.map((note) => note.sessionID).sort()).toEqual(['ses_a', 'ses_c1']);
        expect(s.ui.infos[0]?.message).toBe(
          'Discarded the changes to a.ts. Undo, or Ctrl+Z in its editor, puts them back.',
        );
        s.ui.infos[0]?.answer('Undo');
        await flush();
        expect(s.files.disk.get('/ws/src/a.ts')).toBe('a\nr\nc\n');
        expect(s.stateOf.get(`${rootTurn} src/a.ts`)).toBe('unreviewed');
        expect(s.stateOf.get('msg_v1 src/a.ts')).toBe('unreviewed');
      });

      it(`Discard all, ${order} first: the file and the others discarded, the notes name each session's own`, async () => {
        const s = setup();
        const refs = overlap(s, rootTurn);
        modified(s, 'src/b.ts');
        await s.actions.discard('ses_a', [...refs, { turn: 'msg_u1', path: 'src/b.ts' }], {
          batch: { skipped: [] },
        });
        expect(s.files.disk.get('/ws/src/a.ts')).toBe('a\n');
        expect(s.files.disk.get('/ws/src/b.ts')).toBe('old\n');
        expect(s.ui.confirms).toEqual([]);
        expect(s.stateOf.get(`${rootTurn} src/a.ts`)).toBe('discarded');
        expect(s.stateOf.get('msg_v1 src/a.ts')).toBe('discarded');
        expect(s.ui.infos[0]?.message).toBe('2 files discarded. Undo puts them back.');
        const noteOf = (session: string) =>
          s.notes.find((note) => note.sessionID === session)?.body.text ?? '';
        expect(noteOf('ses_a')).toContain('"src/a.ts"');
        expect(noteOf('ses_a')).toContain('"src/b.ts"');
        expect(noteOf('ses_c1')).toContain('"src/a.ts"');
        expect(noteOf('ses_c1')).not.toContain('b.ts');
      });
    }

    it("Undo puts a subagent's state back with the file even if its change can no longer be read (N1)", async () => {
      const s = setup();
      const refs = overlap(s, 'msg_u1');
      await s.actions.discard('ses_a', refs);
      s.patches.delete('msg_v1 src/a.ts');
      s.ui.infos[0]?.answer('Undo');
      await flush();
      expect(s.files.disk.get('/ws/src/a.ts')).toBe('a\nr\nc\n');
      expect(s.stateOf.get('msg_v1 src/a.ts')).toBe('unreviewed');
      expect(s.ui.warnings).toEqual([]);
    });

    it("a background subagent that wrote after the main session's last turn: taken out first, then all three are", async () => {
      const s = setup();
      const refs = overlap(s, 'msg_u1');
      s.turnSessions.set('msg_z1', 'ses_c2');
      s.patches.set('msg_z1 src/a.ts', patchesOf('src/a.ts', 'a\nr\nc\n', 'a\nr\nc\nb\n'));
      s.files.disk.set('/ws/src/a.ts', 'a\nr\nc\nb\n');
      await s.actions.discard('ses_a', [
        ...refs,
        { session: 'ses_c2', turn: 'msg_z1', path: 'src/a.ts' },
      ]);
      expect(s.files.disk.get('/ws/src/a.ts')).toBe('a\n');
      expect(s.files.writes).toHaveLength(1);
      for (const turn of ['msg_u1', 'msg_v1', 'msg_z1']) {
        expect(s.stateOf.get(`${turn} src/a.ts`)).toBe('discarded');
      }
    });

    it('"applies cleanly" is not enough: a background write far from the hunks is taken out before the main session counts as done', async () => {
      const s = setup();
      s.turnSessions.set('msg_v1', 'ses_c1');
      s.turnSessions.set('msg_z1', 'ses_c2');
      const root = patchesOf('src/a.ts', far, farAfter);
      s.patches.set('msg_u1 src/a.ts', root);
      s.patches.set('msg_v1 src/a.ts', patchesOf('src/a.ts', farChild, farAfter));
      s.patches.set('msg_z1 src/a.ts', patchesOf('src/a.ts', farAfter, `${farAfter}b\n`));
      s.files.disk.set('/ws/src/a.ts', `${farAfter}b\n`);
      // The main session's reverse alone applies cleanly but keeps `b`.
      expect(planDiscard(root, text(`${farAfter}b\n`))).toEqual({
        kind: 'clean',
        step: { kind: 'edit', expected: `${farAfter}b\n`, text: `${far}b\n` },
      });
      const refs = [
        { turn: 'msg_u1', path: 'src/a.ts' },
        { session: 'ses_c1', turn: 'msg_v1', path: 'src/a.ts' },
        { session: 'ses_c2', turn: 'msg_z1', path: 'src/a.ts' },
      ];
      await s.actions.discard('ses_a', refs);
      expect(s.files.disk.get('/ws/src/a.ts')).toBe(far);
      for (const turn of ['msg_u1', 'msg_v1', 'msg_z1']) {
        expect(s.stateOf.get(`${turn} src/a.ts`)).toBe('discarded');
      }
      // The user edited `b`: the background change cannot come out, so nothing is written.
      const user = setup();
      user.turnSessions.set('msg_v1', 'ses_c1');
      user.turnSessions.set('msg_z1', 'ses_c2');
      for (const [key, value] of s.patches) user.patches.set(key, value);
      user.files.disk.set('/ws/src/a.ts', `${farAfter}mine\n`);
      await user.actions.discard('ses_a', refs);
      expect(user.files.disk.get('/ws/src/a.ts')).toBe(`${farAfter}mine\n`);
      expect(user.files.writes).toEqual([]);
      expect(user.stateWrites).toEqual([]);
      expect(user.notes).toEqual([]);
      expect(user.ui.warnings).toEqual([OVERLAP]);
    });

    it('a main session, a subagent and its grandchild that all hold the last write: one write, three states, three notes', async () => {
      const s = setup();
      s.parents.set('ses_c1', 'ses_a');
      s.parents.set('ses_g1', 'ses_c1');
      s.turnSessions.set('msg_v1', 'ses_c1');
      s.turnSessions.set('msg_x1', 'ses_g1');
      s.patches.set('msg_u1 src/a.ts', patchesOf('src/a.ts', 'a\n', 'a\nr\nc\ng\n'));
      s.patches.set('msg_v1 src/a.ts', patchesOf('src/a.ts', 'a\nr\n', 'a\nr\nc\ng\n'));
      s.patches.set('msg_x1 src/a.ts', patchesOf('src/a.ts', 'a\nr\nc\n', 'a\nr\nc\ng\n'));
      s.files.disk.set('/ws/src/a.ts', 'a\nr\nc\ng\n');
      await s.actions.discard('ses_a', [
        { turn: 'msg_u1', path: 'src/a.ts' },
        { session: 'ses_c1', turn: 'msg_v1', path: 'src/a.ts' },
        { session: 'ses_g1', turn: 'msg_x1', path: 'src/a.ts' },
      ]);
      expect(s.files.disk.get('/ws/src/a.ts')).toBe('a\n');
      expect(s.files.writes).toHaveLength(1);
      for (const turn of ['msg_u1', 'msg_v1', 'msg_x1']) {
        expect(s.stateOf.get(`${turn} src/a.ts`)).toBe('discarded');
      }
      expect(s.notes.map((note) => note.sessionID).sort()).toEqual(['ses_a', 'ses_c1', 'ses_g1']);
    });

    it('a session outside the task: its write after the task stops the discard; one before the task is kept', async () => {
      // (a) Line X after the task, far from the hunks: never "before the task", the main
      // session's change does not come out after the subagent's: nothing written.
      const after = setup();
      after.turnSessions.set('msg_v1', 'ses_c1');
      after.patches.set('msg_u1 src/a.ts', patchesOf('src/a.ts', far, farAfter));
      after.patches.set('msg_v1 src/a.ts', patchesOf('src/a.ts', farChild, farAfter));
      after.files.disk.set('/ws/src/a.ts', `${farAfter}X\n`);
      const refs = [
        { turn: 'msg_u1', path: 'src/a.ts' },
        { session: 'ses_c1', turn: 'msg_v1', path: 'src/a.ts' },
      ];
      await after.actions.discard('ses_a', refs);
      expect(after.files.disk.get('/ws/src/a.ts')).toBe(`${farAfter}X\n`);
      expect(after.files.writes).toEqual([]);
      expect(after.stateWrites).toEqual([]);
      expect(after.ui.warnings).toEqual([OVERLAP]);
      // (b) X before the task: in the main session's "before" side, so it stays.
      const before = setup();
      const withX = `${far}X\n`;
      before.turnSessions.set('msg_v1', 'ses_c1');
      before.patches.set('msg_u1 src/a.ts', patchesOf('src/a.ts', withX, `${farAfter}X\n`));
      before.patches.set(
        'msg_v1 src/a.ts',
        patchesOf('src/a.ts', `${farChild}X\n`, `${farAfter}X\n`),
      );
      before.files.disk.set('/ws/src/a.ts', `${farAfter}X\n`);
      await before.actions.discard('ses_a', refs);
      expect(before.files.disk.get('/ws/src/a.ts')).toBe(withX);
      expect(before.stateOf.get('msg_u1 src/a.ts')).toBe('discarded');
      expect(before.stateOf.get('msg_v1 src/a.ts')).toBe('discarded');
    });

    it('no main session in the row (two subagents, or its change already discarded): all or nothing, nothing written', async () => {
      for (const rootDiscarded of [false, true]) {
        const s = setup();
        s.turnSessions.set('msg_v1', 'ses_c1');
        s.turnSessions.set('msg_y1', 'ses_c2');
        s.patches.set('msg_v1 src/a.ts', patchesOf('src/a.ts', 'a\n', 'a\nr\nc\n'));
        s.patches.set('msg_y1 src/a.ts', patchesOf('src/a.ts', 'a\nr\n', 'a\nr\nc\n'));
        s.files.disk.set('/ws/src/a.ts', 'a\nr\nc\n');
        const refs: { session?: string; turn: string; path: string }[] = [
          { session: 'ses_c1', turn: 'msg_v1', path: 'src/a.ts' },
          { session: 'ses_c2', turn: 'msg_y1', path: 'src/a.ts' },
        ];
        if (rootDiscarded) {
          s.patches.set('msg_u1 src/a.ts', patchesOf('src/a.ts', 'a\n', 'a\nr\nc\n'));
          s.stateOf.set('msg_u1 src/a.ts', 'discarded');
          refs.unshift({ turn: 'msg_u1', path: 'src/a.ts' });
        }
        await s.actions.discard('ses_a', refs);
        expect(s.files.disk.get('/ws/src/a.ts')).toBe('a\nr\nc\n');
        expect(s.files.writes).toEqual([]);
        expect(s.stateWrites).toEqual([]);
        expect(s.notes).toEqual([]);
        expect(s.ui.warnings).toEqual([OVERLAP]);
      }
    });

    it('an added file: deleted, both discarded; Undo creates it again', async () => {
      const s = setup();
      s.turnSessions.set('msg_v1', 'ses_c1');
      s.patches.set('msg_u1 src/a.ts', patchesOf('src/a.ts', null, 'a\nr\nc\n'));
      s.patches.set('msg_v1 src/a.ts', patchesOf('src/a.ts', 'a\nr\n', 'a\nr\nc\n'));
      s.files.disk.set('/ws/src/a.ts', 'a\nr\nc\n');
      await s.actions.discard('ses_a', [
        { turn: 'msg_u1', path: 'src/a.ts' },
        { session: 'ses_c1', turn: 'msg_v1', path: 'src/a.ts' },
      ]);
      expect(s.files.disk.has('/ws/src/a.ts')).toBe(false);
      expect(s.files.writes.map((write) => write.step.kind)).toEqual(['delete']);
      expect(s.stateOf.get('msg_u1 src/a.ts')).toBe('discarded');
      expect(s.stateOf.get('msg_v1 src/a.ts')).toBe('discarded');
      s.ui.infos[0]?.answer('Undo');
      await flush();
      expect(s.files.disk.get('/ws/src/a.ts')).toBe('a\nr\nc\n');
      expect(s.stateOf.get('msg_v1 src/a.ts')).toBe('unreviewed');
    });

    it('a file that changes between the plan and the write: the check again refuses, nothing written', async () => {
      const s = setup();
      const refs = overlap(s, 'msg_u1');
      s.files.afterRead = (file, reads) => {
        if (reads === 1) s.files.disk.set(file, 'a\nr\nc\nmore\n');
      };
      await s.actions.discard('ses_a', refs);
      expect(s.files.writes).toEqual([]);
      expect(s.stateWrites).toEqual([]);
      expect(s.notes).toEqual([]);
      expect(s.ui.warnings).toEqual(['a.ts changed while it was discarded. Nothing was written.']);
    });

    it('a subagent and its grandchild whose changes follow each other: one write, every state, Undo puts all back', async () => {
      const s = setup();
      s.turnSessions.set('msg_v1', 'ses_c1');
      s.turnSessions.set('msg_x1', 'ses_g1');
      s.patches.set('msg_v1 src/a.ts', patchesOf('src/a.ts', 'a\n', 'a\nb\n'));
      s.patches.set('msg_x1 src/a.ts', patchesOf('src/a.ts', 'a\nb\n', 'a\nb\nc\n'));
      s.files.disk.set('/ws/src/a.ts', 'a\nb\nc\n');
      await s.actions.discard(
        'ses_a',
        [
          { session: 'ses_c1', turn: 'msg_v1', path: 'src/a.ts' },
          { session: 'ses_g1', turn: 'msg_x1', path: 'src/a.ts' },
        ],
        { batch: { skipped: [] } },
      );
      expect(s.files.disk.get('/ws/src/a.ts')).toBe('a\n');
      expect(s.files.writes).toHaveLength(1);
      expect(s.stateOf.get('msg_v1 src/a.ts')).toBe('discarded');
      expect(s.stateOf.get('msg_x1 src/a.ts')).toBe('discarded');
      expect(s.notes.map((note) => note.sessionID)).toEqual(['ses_a', 'ses_g1', 'ses_c1']);
      s.ui.infos[0]?.answer('Undo');
      await flush();
      expect(s.files.disk.get('/ws/src/a.ts')).toBe('a\nb\nc\n');
      expect(s.stateOf.get('msg_v1 src/a.ts')).toBe('unreviewed');
      expect(s.stateOf.get('msg_x1 src/a.ts')).toBe('unreviewed');
    });
  });

  describe("a discard in a subagent's own chat (#303, review 1 M7)", () => {
    it('is refused while the main session works', async () => {
      const s = setup();
      s.parents.set('ses_c1', 'ses_a');
      s.turnSessions.set('msg_v1', 'ses_c1');
      s.patches.set('msg_v1 src/a.ts', patchesOf('src/a.ts', 'old\n', 'agent\n'));
      s.files.disk.set('/ws/src/a.ts', 'agent\n');
      s.busyTrees.add('ses_a');
      await s.actions.discard('ses_c1', [{ turn: 'msg_v1', path: 'src/a.ts' }]);
      expect(s.files.disk.get('/ws/src/a.ts')).toBe('agent\n');
      expect(s.ui.warnings).toEqual(['Stop the main session first to discard.']);
    });

    it("names the main session only when the subagent's own sessions are idle (review 2 N3); Undo too", async () => {
      const s = setup();
      s.parents.set('ses_c1', 'ses_a');
      s.turnSessions.set('msg_v1', 'ses_c1');
      s.patches.set('msg_v1 src/a.ts', patchesOf('src/a.ts', 'old\n', 'agent\n'));
      s.files.disk.set('/ws/src/a.ts', 'agent\n');
      s.busyTrees.add('ses_a');
      s.busyTrees.add('ses_c1');
      await s.actions.discard('ses_c1', [{ turn: 'msg_v1', path: 'src/a.ts' }]);
      expect(s.ui.warnings).toEqual(['Stop the agent first to discard.']);
      s.busyTrees.clear();
      await s.actions.discard('ses_c1', [{ turn: 'msg_v1', path: 'src/a.ts' }]);
      expect(s.files.disk.get('/ws/src/a.ts')).toBe('old\n');
      s.busyTrees.add('ses_a');
      s.ui.infos[0]?.answer('Undo');
      await flush();
      expect(s.ui.warnings.at(-1)).toBe('Stop the main session first to undo the discard.');
      expect(s.files.disk.get('/ws/src/a.ts')).toBe('old\n');
    });

    it('tells the subagent and its main session', async () => {
      const s = setup();
      s.parents.set('ses_c1', 'ses_a');
      s.turnSessions.set('msg_v1', 'ses_c1');
      s.patches.set('msg_v1 src/a.ts', patchesOf('src/a.ts', 'old\n', 'agent\n'));
      s.files.disk.set('/ws/src/a.ts', 'agent\n');
      await s.actions.discard('ses_c1', [{ turn: 'msg_v1', path: 'src/a.ts' }]);
      expect(s.files.disk.get('/ws/src/a.ts')).toBe('old\n');
      expect(s.notes.map((note) => [note.sessionID, note.body.resume])).toEqual([
        ['ses_c1', false],
        ['ses_a', false],
      ]);
    });
  });

  it("Accept of a task row (#303): each session's change in its own session", async () => {
    const s = setup();
    s.turnSessions.set('msg_v1', 'ses_c1');
    await s.actions.accept('ses_a', [
      { turn: 'msg_u1', path: 'src/a.ts' },
      { session: 'ses_c1', turn: 'msg_v1', path: 'src/a.ts' },
    ]);
    expect(s.stateWrites).toEqual([
      { sessionID: 'ses_a', turn: 'msg_u1' },
      { sessionID: 'ses_c1', turn: 'msg_v1' },
    ]);
  });

  it('30 files of two turns in one burst: 30 writes, one note, one state write per turn', async () => {
    const s = setup();
    const refs = Array.from({ length: 30 }, (_, index) => ({
      turn: index < 15 ? 'msg_u1' : 'msg_u2',
      path: `f${String(index)}.ts`,
    }));
    for (const ref of refs) modified(s, ref.path, ref.turn);
    await s.actions.discard('ses_a', refs);
    expect(s.files.writes).toHaveLength(30);
    expect(s.notes).toHaveLength(1);
    expect(s.notes[0]?.body.text).toContain('30 files');
    expect(s.states.map((each) => [each.turn, each.files.size])).toEqual([
      ['msg_u1', 15],
      ['msg_u2', 15],
    ]);
    expect(s.ui.infos[0]?.message).toBe('Discarded the changes to 30 files. Undo puts them back.');
  });

  describe('Discard all of a task result (#235): a batch', () => {
    it('skips a conflict and unsaved changes without asking, one note, one state write, one message naming 3', async () => {
      const s = setup();
      modified(s, 'src/a.ts');
      // The user changed the agent's line: a conflict, skipped, not asked about.
      modified(s, 'src/b.ts');
      s.files.disk.set('/ws/src/b.ts', 'mine\n');
      // Unsaved changes: skipped.
      modified(s, 'src/c.ts');
      s.files.dirty.add('/ws/src/c.ts');
      await s.actions.discard(
        'ses_a',
        ['src/a.ts', 'src/b.ts', 'src/c.ts'].map((path) => ({ turn: 'msg_u1', path })),
        { batch: { skipped: ['img/logo.png', 'docs/latin1.txt'] } },
      );
      expect(s.ui.confirms).toEqual([]);
      expect(s.ui.warnings).toEqual([]);
      expect(s.files.disk.get('/ws/src/a.ts')).toBe('old\n');
      expect(s.files.disk.get('/ws/src/b.ts')).toBe('mine\n');
      expect(s.notes).toHaveLength(1);
      expect(s.states).toEqual([{ turn: 'msg_u1', files: new Map([['src/a.ts', 'discarded']]) }]);
      expect(s.ui.infos.map((info) => info.message)).toEqual([
        '1 file discarded, 4 not discarded: logo.png, latin1.txt, b.ts and 1 more. Undo puts them back.',
      ]);
    });

    it('1,000 files: one note naming 50 and "and 950 more", one state write', async () => {
      const s = setup();
      const refs = Array.from({ length: 1000 }, (_, index) => ({
        turn: 'msg_u1',
        path: `f${String(index)}.ts`,
      }));
      for (const ref of refs) modified(s, ref.path);
      await s.actions.discard('ses_a', refs, { batch: { skipped: [] } });
      expect(s.notes).toHaveLength(1);
      expect(s.notes[0]?.body.text).toContain('and 950 more');
      expect(s.states).toHaveLength(1);
      expect(s.ui.infos.map((info) => info.message)).toEqual([
        '1000 files discarded. Undo puts them back.',
      ]);
    });

    it('nothing could be discarded: only the message, no note, no state', async () => {
      const s = setup();
      await s.actions.discard('ses_a', [], { batch: { skipped: ['img/logo.png'] } });
      expect(s.notes).toEqual([]);
      expect(s.states).toEqual([]);
      expect(s.ui.infos.map((info) => info.message)).toEqual([
        '0 files discarded, 1 not discarded: logo.png.',
      ]);
    });
  });

  it('while the session or a subagent works, or not connected: nothing read or written', async () => {
    const s = setup();
    modified(s, 'a.ts');
    s.busy.value = true;
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'a.ts' }]);
    s.busy.value = false;
    s.connected.value = false;
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'a.ts' }]);
    expect(s.ui.warnings).toEqual([
      'Stop the agent first to discard.',
      'Not connected to OpenCode.',
    ]);
    expect(s.files.reads).toEqual([]);
    expect(s.files.writes).toEqual([]);
  });

  it('a running turn, a discarded change, 0 changes: nothing happens', async () => {
    const s = setup();
    modified(s, 'a.ts');
    s.running.add('msg_u1');
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'a.ts' }]);
    s.running.clear();
    s.stateOf.set('msg_u1 a.ts', 'discarded');
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'a.ts' }]);
    await s.actions.discard('ses_a', []);
    expect(s.files.writes).toEqual([]);
    expect(s.notes).toEqual([]);
  });

  it('a change the manager does not list: "no longer available", nothing read', async () => {
    const s = setup();
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'a.ts' }]);
    expect(s.ui.warnings).toEqual(['a.ts: this change is no longer available.']);
    expect(s.files.reads).toEqual([]);
  });

  it('outside the workspace, a link out of it, or a path that is not confined: never written', async () => {
    const s = setup();
    for (const path of ['out.ts', '../etc/passwd', '.git/config', 'a/./b.ts', 'con.txt']) {
      modified(s, path);
    }
    s.files.outside.add('out.ts');
    await s.actions.discard(
      'ses_a',
      ['out.ts', '../etc/passwd', '.git/config', 'a/./b.ts', 'con.txt'].map((path) => ({
        turn: 'msg_u1',
        path,
      })),
    );
    // The paths that are not confined never reach the lookup.
    expect(s.files.resolved).toEqual(['out.ts']);
    expect(s.files.writes).toEqual([]);
    // One warning names them all.
    expect(s.ui.warnings).toHaveLength(1);
    expect(s.ui.warnings[0]?.match(/not in a workspace folder/g)).toHaveLength(5);
    expect(s.notes).toEqual([]);
  });

  it('a refusal says why: Revert, unsaved changes, an added file the user changed', async () => {
    const s = setup();
    s.patches.set('msg_u1 bin.png', patchesOf('bin.png', 'a\n', 'b\n', { binary: true }));
    s.files.disk.set('/ws/bin.png', 'b\n');
    modified(s, 'dirty.ts');
    s.files.dirty.add('/ws/dirty.ts');
    s.patches.set('msg_u1 new.ts', patchesOf('new.ts', null, 'a\n'));
    s.files.disk.set('/ws/new.ts', 'a\nmine\n');
    await s.actions.discard(
      'ses_a',
      ['bin.png', 'dirty.ts', 'new.ts'].map((path) => ({ turn: 'msg_u1', path })),
    );
    // One warning, each reason in it.
    expect(s.ui.warnings).toEqual([
      [
        'bin.png cannot be discarded on its own. Use Revert to before this message.',
        'Save or revert your unsaved changes to dirty.ts first.',
        'new.ts changed since the agent created it, so it is not deleted. Use Revert to before this message.',
      ].join(' '),
    ]);
    expect(s.files.writes).toEqual([]);
  });

  it('a conflict asks: Cancel writes nothing; Restore writes the "before" side', async () => {
    const s = setup();
    modified(s, 'a.ts');
    s.files.disk.set('/ws/a.ts', 'mine\n');
    s.ui.confirmAnswer = false;
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'a.ts' }]);
    expect(s.ui.confirms).toEqual([
      'The change to a.ts cannot be taken out on its own: the file changed since.',
    ]);
    expect(s.files.writes).toEqual([]);
    s.ui.confirmAnswer = true;
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'a.ts' }]);
    expect(s.files.writes).toEqual([
      { file: '/ws/a.ts', step: { kind: 'edit', expected: 'mine\n', text: 'old\n' } },
    ]);
  });

  it('a file that changes between the check and the write: nothing written', async () => {
    const s = setup();
    modified(s, 'a.ts');
    s.files.afterRead = (file, reads) => {
      if (reads === 1) s.files.disk.set(file, 'agent\nmore\n');
    };
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'a.ts' }]);
    expect(s.ui.warnings).toEqual(['a.ts changed while it was discarded. Nothing was written.']);
    expect(s.files.writes).toEqual([]);
    expect(s.notes).toEqual([]);
  });

  it('the agent starts while the user is asked: nothing written', async () => {
    const s = setup();
    modified(s, 'a.ts');
    s.files.disk.set('/ws/a.ts', 'mine\n');
    s.ui.confirm = (message: string) => {
      s.ui.confirms.push(message);
      s.busy.value = true;
      return Promise.resolve(true);
    };
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'a.ts' }]);
    expect(s.ui.warnings).toEqual(['Stop the agent first to discard.']);
    expect(s.files.writes).toEqual([]);
  });

  it('a write the host refuses or that fails: no state, no note', async () => {
    const s = setup();
    modified(s, 'a.ts');
    s.files.outcome = 'failed';
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'a.ts' }]);
    expect(s.ui.warnings).toEqual(['Could not write a.ts.']);
    expect(s.states).toEqual([]);
    expect(s.notes).toEqual([]);
  });

  it('a note that fails keeps the state and warns "The agent was not told."', async () => {
    const s = setup();
    modified(s, 'a.ts');
    s.noteFails.value = true;
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'a.ts' }]);
    expect(s.stateOf.get('msg_u1 a.ts')).toBe('discarded');
    expect(s.ui.warnings).toEqual(['The agent was not told.']);
  });

  it('Undo of an added file creates it again with its content; of a deleted file deletes it again', async () => {
    const s = setup();
    s.patches.set('msg_u1 new.ts', patchesOf('new.ts', null, '\uFEFFa\r\n'));
    s.files.disk.set('/ws/new.ts', '\uFEFFa\r\n');
    s.patches.set('msg_u1 gone.ts', patchesOf('gone.ts', 'x\n', null));
    await s.actions.discard('ses_a', [
      { turn: 'msg_u1', path: 'new.ts' },
      { turn: 'msg_u1', path: 'gone.ts' },
    ]);
    expect(s.files.disk.has('/ws/new.ts')).toBe(false);
    expect(s.files.disk.get('/ws/gone.ts')).toBe('x\n');
    s.ui.infos[0]?.answer('Undo');
    await flush();
    expect(s.files.disk.get('/ws/new.ts')).toBe('\uFEFFa\r\n');
    expect(s.files.disk.has('/ws/gone.ts')).toBe(false);
  });

  it('Undo of a file changed since the discard leaves it and says so', async () => {
    const s = setup();
    modified(s, 'a.ts');
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'a.ts' }]);
    s.files.outcome = 'changed';
    s.ui.infos[0]?.answer('Undo');
    await flush();
    expect(s.ui.warnings).toEqual(['a.ts changed since the discard, so Undo did not put it back.']);
    expect(s.stateOf.get('msg_u1 a.ts')).toBe('discarded');
  });

  describe('Undo has the guards of Discard (review 1 of #279)', () => {
    /** Discards a.ts (modified) and returns the answer of its message. */
    const discarded = async (s: Setup) => {
      modified(s, 'a.ts');
      await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'a.ts' }]);
      expect(s.files.disk.get('/ws/a.ts')).toBe('old\n');
      const info = s.ui.infos[0];
      if (!info) throw new Error('no message');
      return async () => {
        info.answer('Undo');
        await flush();
      };
    };

    it('while the agent runs: refused, nothing written', async () => {
      const s = setup();
      const undo = await discarded(s);
      s.busy.value = true;
      await undo();
      expect(s.ui.warnings).toEqual(['Stop the agent first to undo the discard.']);
      expect(s.files.disk.get('/ws/a.ts')).toBe('old\n');
      expect(s.stateOf.get('msg_u1 a.ts')).toBe('discarded');
      expect(s.notes).toHaveLength(1);
    });

    it('after the session worked again, or after "Revert to before this message": refused', async () => {
      const worked = setup();
      const undoWorked = await discarded(worked);
      worked.messages.push({ id: 'msg_u3' });
      await undoWorked();
      const reverted = setup();
      const undoReverted = await discarded(reverted);
      reverted.revert.value = { messageID: 'msg_u1' };
      await undoReverted();
      for (const s of [worked, reverted]) {
        expect(s.ui.warnings).toEqual([
          'The session changed since the discard, so Undo no longer puts the files back.',
        ]);
        expect(s.files.disk.get('/ws/a.ts')).toBe('old\n');
        expect(s.notes).toHaveLength(1);
      }
    });

    it('a change no longer listed (a committed revert): that file stays', async () => {
      const s = setup();
      const undo = await discarded(s);
      s.patches.clear();
      await undo();
      expect(s.ui.warnings).toEqual([
        'a.ts: this change is no longer available, so Undo did not put it back.',
      ]);
      expect(s.files.disk.get('/ws/a.ts')).toBe('old\n');
    });

    it('a parent folder that became a link out of the workspace: never written', async () => {
      const s = setup();
      const undo = await discarded(s);
      s.files.outside.add('a.ts');
      const writes = s.files.writes.length;
      await undo();
      expect(s.ui.warnings).toEqual([
        'a.ts is not in a workspace folder, so Undo did not put it back.',
      ]);
      expect(s.files.writes).toHaveLength(writes);
    });
  });

  it('one call: the same change twice is taken once; one file of two turns goes newest turn first, back to before both; Undo goes in reverse', async () => {
    const s = setup();
    s.patches.set('msg_u1 f.ts', patchesOf('f.ts', 'a\n', 'b\n'));
    s.patches.set('msg_u2 f.ts', patchesOf('f.ts', 'b\n', 'c\n'));
    s.files.disk.set('/ws/f.ts', 'c\n');
    await s.actions.discard('ses_a', [
      { turn: 'msg_u1', path: 'f.ts' },
      { turn: 'msg_u2', path: 'f.ts' },
      { turn: 'msg_u1', path: 'f.ts' },
    ]);
    expect(s.files.writes.map((each) => each.step)).toEqual([
      { kind: 'edit', expected: 'c\n', text: 'b\n' },
      { kind: 'edit', expected: 'b\n', text: 'a\n' },
    ]);
    expect(s.files.disk.get('/ws/f.ts')).toBe('a\n');
    expect(s.ui.warnings).toEqual([]);
    expect(s.notes).toHaveLength(1);
    s.ui.infos[0]?.answer('Undo');
    await flush();
    expect(s.files.disk.get('/ws/f.ts')).toBe('c\n');
    expect(s.stateOf.get('msg_u1 f.ts')).toBe('unreviewed');
    expect(s.stateOf.get('msg_u2 f.ts')).toBe('unreviewed');
  });

  it('two single discards of one file of two turns: Undo of the first leaves the file as the second left it', async () => {
    const s = setup();
    s.patches.set('msg_u1 f.ts', patchesOf('f.ts', 'a\n', 'b\n'));
    s.patches.set('msg_u2 f.ts', patchesOf('f.ts', 'b\n', 'c\n'));
    s.files.disk.set('/ws/f.ts', 'c\n');
    await s.actions.discard('ses_a', [{ turn: 'msg_u2', path: 'f.ts' }]);
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'f.ts' }]);
    expect(s.files.disk.get('/ws/f.ts')).toBe('a\n');
    s.ui.infos[0]?.answer('Undo');
    await flush();
    expect(s.ui.warnings).toEqual(['f.ts changed since the discard, so Undo did not put it back.']);
    expect(s.files.disk.get('/ws/f.ts')).toBe('a\n');
    expect(s.stateOf.get('msg_u1 f.ts')).toBe('discarded');
    expect(s.stateOf.get('msg_u2 f.ts')).toBe('discarded');
    // The second one's Undo brings turn 1's change back, and only its state.
    s.ui.infos[1]?.answer('Undo');
    await flush();
    expect(s.files.disk.get('/ws/f.ts')).toBe('b\n');
    expect(s.stateOf.get('msg_u1 f.ts')).toBe('unreviewed');
    expect(s.stateOf.get('msg_u2 f.ts')).toBe('discarded');
  });

  it('the older of two turns of one file alone (review 2): its restore takes out the later one too, which is discarded with it and comes back with Undo', async () => {
    const s = setup();
    s.patches.set('msg_u1 f.ts', patchesOf('f.ts', 'a\n', 'b\n'));
    s.patches.set('msg_u2 f.ts', patchesOf('f.ts', 'b\n', 'c\n'));
    s.files.disk.set('/ws/f.ts', 'c\n');
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'f.ts' }]);
    expect(s.ui.details).toEqual([
      'Restoring writes the whole file as it was before this change. That also discards the changes to it from 1 later message.',
    ]);
    expect(s.files.disk.get('/ws/f.ts')).toBe('a\n');
    expect(s.stateOf.get('msg_u1 f.ts')).toBe('discarded');
    expect(s.stateOf.get('msg_u2 f.ts')).toBe('discarded');
    expect(s.notes.map((note) => note.body.text)).toEqual([
      'The user discarded your changes to "f.ts"; the file is back to its content before your change. This also took out your changes to "f.ts" from later messages.',
    ]);
    expect(s.ui.infos[0]?.message).toBe(
      'Discarded the changes to f.ts. Undo, or Ctrl+Z in its editor, puts them back.',
    );
    // The later turn afterwards: already discarded, nothing to write, no second restore.
    const writes = s.files.writes.length;
    await s.actions.discard('ses_a', [{ turn: 'msg_u2', path: 'f.ts' }]);
    expect(s.files.writes).toHaveLength(writes);
    expect(s.ui.infos).toHaveLength(1);
    s.ui.infos[0]?.answer('Undo');
    await flush();
    expect(s.files.disk.get('/ws/f.ts')).toBe('c\n');
    expect(s.stateOf.get('msg_u1 f.ts')).toBe('unreviewed');
    expect(s.stateOf.get('msg_u2 f.ts')).toBe('unreviewed');
    expect(s.ui.warnings).toEqual([]);
  });

  it('the later turn deleted the file (review 2): the older one recreates it, and the deletion is discarded with it', async () => {
    const s = setup();
    s.patches.set('msg_u1 f.ts', patchesOf('f.ts', 'a\n', 'b\n'));
    s.patches.set('msg_u2 f.ts', patchesOf('f.ts', 'b\n', null));
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'f.ts' }]);
    expect(s.ui.details).toEqual([
      'Restoring writes the whole file as it was before this change. That also discards the changes to it from 1 later message.',
    ]);
    expect(s.files.disk.get('/ws/f.ts')).toBe('a\n');
    expect(s.stateOf.get('msg_u2 f.ts')).toBe('discarded');
    s.ui.infos[0]?.answer('Undo');
    await flush();
    expect(s.files.disk.has('/ws/f.ts')).toBe(false);
    expect(s.stateOf.get('msg_u1 f.ts')).toBe('unreviewed');
    expect(s.stateOf.get('msg_u2 f.ts')).toBe('unreviewed');
  });

  it('later turns (review 2): 2 are counted; one taken out in the same burst, a discarded or a running one is not; none: the plain text', async () => {
    const s = setup();
    s.patches.set('msg_u1 f.ts', patchesOf('f.ts', 'a\n', 'b\n'));
    s.patches.set('msg_u2 f.ts', patchesOf('f.ts', 'b\n', 'c\n'));
    s.patches.set('msg_u3 f.ts', patchesOf('f.ts', 'c\n', 'd\n'));
    s.files.disk.set('/ws/f.ts', 'd\n');
    s.ui.confirmAnswer = false;
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'f.ts' }]);
    expect(s.ui.details.at(-1)).toBe(
      'Restoring writes the whole file as it was before this change. That also discards the changes to it from 2 later messages.',
    );
    expect(s.files.writes).toEqual([]);
    // msg_u3 goes first and cleanly: only msg_u2 is left for the restore.
    s.ui.confirmAnswer = true;
    await s.actions.discard('ses_a', [
      { turn: 'msg_u1', path: 'f.ts' },
      { turn: 'msg_u3', path: 'f.ts' },
    ]);
    expect(s.ui.details.at(-1)).toBe(
      'Restoring writes the whole file as it was before this change. That also discards the changes to it from 1 later message.',
    );
    expect(s.files.disk.get('/ws/f.ts')).toBe('a\n');
    expect(s.states.filter((each) => each.turn === 'msg_u3')).toHaveLength(1);
    expect(s.stateOf.get('msg_u2 f.ts')).toBe('discarded');
    // A later turn already discarded, or one that runs, is not counted.
    const t2 = setup();
    t2.patches.set('msg_u1 g.ts', patchesOf('g.ts', 'a\n', 'b\n'));
    t2.patches.set('msg_u2 g.ts', patchesOf('g.ts', 'b\n', 'c\n'));
    t2.patches.set('msg_u3 g.ts', patchesOf('g.ts', 'c\n', 'd\n'));
    t2.stateOf.set('msg_u2 g.ts', 'discarded');
    t2.running.add('msg_u3');
    t2.files.disk.set('/ws/g.ts', 'mine\n');
    t2.ui.confirmAnswer = false;
    await t2.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'g.ts' }]);
    expect(t2.ui.details).toEqual([
      'Restoring writes the whole file as it was before this change.',
    ]);
  });

  it('bits that could not be set (review 2): the text counts as discarded, a warning says so; editor changes during the write: nothing recorded', async () => {
    const s = setup();
    modified(s, 'a.ts');
    s.files.outcome = 'modeLost';
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'a.ts' }]);
    expect(s.stateOf.get('msg_u1 a.ts')).toBe('discarded');
    expect(s.ui.warnings).toEqual(['a.ts was written, but its permission bits could not be set.']);
    expect(s.ui.infos[0]?.actions).toEqual(['Undo']);
    modified(s, 'b.ts');
    s.files.outcome = 'unsaved';
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'b.ts' }]);
    expect(s.stateOf.get('msg_u1 b.ts')).toBeUndefined();
    expect(s.ui.warnings.at(-1)).toBe(
      'b.ts changed in its editor while it was written, so it was not saved. Check its unsaved changes.',
    );
  });

  it('a content and mode change (review 2): the discard sets the old bits, its Undo the new ones', async () => {
    const s = setup();
    const both = patchesOf('run.sh', 'echo a\n', 'echo b\n');
    if (!both.whole) throw new Error('no patch');
    both.whole.patch = both.whole.patch.replace(
      'diff --git a/run.sh b/run.sh\n',
      'diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n',
    );
    s.patches.set('msg_u1 run.sh', both);
    s.files.disk.set('/ws/run.sh', 'echo b\n');
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'run.sh' }]);
    s.ui.infos[0]?.answer('Undo');
    await flush();
    expect(s.files.writes.map((each) => each.step)).toEqual([
      { kind: 'edit', expected: 'echo b\n', text: 'echo a\n', mode: 0o644, undoMode: 0o755 },
      { kind: 'edit', expected: 'echo a\n', text: 'echo b\n', mode: 0o755, undoMode: 0o644 },
    ]);
  });

  it('a change that throws on its way: the ones before it still get their state, note and Undo', async () => {
    const s = setup();
    modified(s, 'a.ts');
    modified(s, 'b.ts');
    s.files.afterRead = (file) => {
      if (file === '/ws/b.ts') throw new Error('EIO');
    };
    await s.actions.discard('ses_a', [
      { turn: 'msg_u1', path: 'a.ts' },
      { turn: 'msg_u1', path: 'b.ts' },
    ]);
    expect(s.stateOf.get('msg_u1 a.ts')).toBe('discarded');
    expect(s.stateOf.get('msg_u1 b.ts')).toBeUndefined();
    expect(s.notes.map((note) => note.body.text)).toEqual([
      'The user discarded your changes to "a.ts"; the file is back to its content before your change.',
    ]);
    expect(s.ui.warnings).toEqual(['Could not write b.ts.']);
    expect(s.ui.infos[0]?.actions).toEqual(['Undo']);
  });

  it("saving changed the file again (format on save): it says so, the note too; Undo puts the agent's version back", async () => {
    const s = setup();
    modified(s, 'a.ts');
    s.files.formatter = (text) => `${text}// formatted\n`;
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'a.ts' }]);
    expect(s.files.disk.get('/ws/a.ts')).toBe('old\n// formatted\n');
    expect(s.ui.warnings).toEqual([
      'a.ts was saved, but saving changed it again (format on save, for example). Check the file.',
    ]);
    expect(s.notes[0]?.body.text).toBe(
      'The user discarded your changes to "a.ts"; the file is back to its content before your change. Saving changed "a.ts" again (a formatter, for example), so it is not exactly as before.',
    );
    s.files.formatter = undefined;
    s.ui.infos[0]?.answer('Undo');
    await flush();
    expect(s.files.disk.get('/ws/a.ts')).toBe('agent\n');
  });

  it('the message: no Ctrl+Z for a deleted file; a file already as before needs no question, no write, no note and no Undo', async () => {
    const s = setup();
    s.patches.set('msg_u1 gone.ts', patchesOf('gone.ts', 'x\n', null));
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'gone.ts' }]);
    expect(s.ui.infos[0]?.message).toBe('Discarded the changes to gone.ts. Undo puts them back.');
    modified(s, 'a.ts');
    s.files.disk.set('/ws/a.ts', 'old\n');
    const writes = s.files.writes.length;
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'a.ts' }]);
    expect(s.ui.confirms).toEqual([]);
    expect(s.files.writes).toHaveLength(writes);
    expect(s.notes).toHaveLength(1);
    expect(s.stateOf.get('msg_u1 a.ts')).toBe('discarded');
    expect(s.ui.infos[1]).toMatchObject({ message: 'Discarded the changes to a.ts.', actions: [] });
  });

  it('a name with control or bidi characters shows them as U+FFFD in its warning', async () => {
    const s = setup();
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'dir/a\u202Eb\n.ts' }]);
    s.patches.set('msg_u1 dir/a\u202Eb\n.ts', patchesOf('x.ts', 'a\n', 'b\n'));
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'dir/a\u202Eb\n.ts' }]);
    expect(s.ui.warnings).toEqual([
      'a\uFFFDb\uFFFD.ts: this change is no longer available.',
      'a\uFFFDb\uFFFD.ts is not in a workspace folder, so it is not discarded.',
    ]);
  });

  it('Undo of an added executable that the discard deleted keeps its permission bits', async () => {
    const s = setup();
    s.patches.set('msg_u1 run.sh', patchesOf('run.sh', null, 'echo\n', {}, '100755'));
    s.files.disk.set('/ws/run.sh', 'echo\n');
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'run.sh' }]);
    s.ui.infos[0]?.answer('Undo');
    await flush();
    expect(s.files.writes.map((each) => each.step)).toEqual([
      { kind: 'delete', expected: 'echo\n', mode: 0o755 },
      { kind: 'create', text: 'echo\n', mode: 0o755 },
    ]);
  });

  it('a second discard while one runs is refused', async () => {
    const s = setup();
    modified(s, 'a.ts');
    s.ui.confirmAnswer = true;
    s.files.disk.set('/ws/a.ts', 'mine\n');
    let release: (yes: boolean) => void = () => undefined;
    s.ui.confirm = () => new Promise<boolean>((resolve) => (release = resolve));
    const first = s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'a.ts' }]);
    await flush();
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'a.ts' }]);
    expect(s.ui.warnings).toEqual(['A discard in this session is already on its way.']);
    release(false);
    await first;
  });

  it('#333: a file a deleted subagent changed too: the message says its change is not known and stays to review (1 named; n and 30 counted; one not discarded is not)', async () => {
    const one = setup();
    modified(one, 'src/a.ts');
    await one.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'src/a.ts', subagentToo: true }]);
    expect(one.files.disk.get('/ws/src/a.ts')).toBe('old\n');
    expect(one.ui.infos[0]?.message).toBe(
      'Discarded the changes to a.ts. Undo, or Ctrl+Z in its editor, puts them back. A subagent changed a.ts too, and its change is not known: the row stays to review until you accept it.',
    );
    for (const count of [3, 30]) {
      const s = setup();
      const refs = Array.from({ length: count + 2 }, (_, i) => {
        const path = `src/f${String(i)}.ts`;
        modified(s, path);
        return i < count
          ? { turn: 'msg_u1', path, subagentToo: true as const }
          : { turn: 'msg_u1', path };
      });
      // One of them conflicts: not discarded, not named in the note.
      s.files.disk.set('/ws/src/f0.ts', 'mine\n');
      await s.actions.discard('ses_a', refs, { batch: { skipped: [] } });
      expect(s.ui.infos[0]?.message).toBe(
        `${String(count + 1)} files discarded, 1 not discarded: f0.ts. Undo puts them back. ${String(count - 1)} of these files were also changed by a subagent whose change is not known: their rows stay to review until you accept them.`,
      );
    }
    // Two, one of them not discarded: the one left is named.
    const two = setup();
    modified(two, 'src/a.ts');
    modified(two, 'src/b.ts');
    two.files.disk.set('/ws/src/b.ts', 'mine\n');
    await two.actions.discard(
      'ses_a',
      [
        { turn: 'msg_u1', path: 'src/a.ts', subagentToo: true },
        { turn: 'msg_u1', path: 'src/b.ts', subagentToo: true },
      ],
      { batch: { skipped: [] } },
    );
    expect(two.ui.infos[0]?.message).toBe(
      '1 file discarded, 1 not discarded: b.ts. Undo puts them back. 1 of these files was also changed by a subagent whose change is not known: its row stays to review until you accept it.',
    );
  });

  it('#333 (review 1 of #335, M2): a row Discard of a file whose main session change is discarded already, with a subagent part open, says so; without that part it stays quiet', async () => {
    const s = setup();
    modified(s, 'src/a.ts');
    s.stateOf.set('msg_u1 src/a.ts', 'discarded');
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'src/a.ts' }]);
    expect(s.ui.infos).toEqual([]);
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'src/a.ts', subagentToo: true }]);
    expect(s.ui.infos.map((info) => info.message)).toEqual([
      'The main session’s change to a.ts is discarded already, but a subagent’s change to it is still to review: accept it.',
    ]);
    expect(s.files.disk.get('/ws/src/a.ts')).toBe('agent\n');
    expect(s.ui.warnings).toEqual([]);
    // Busy: the refusal is the only word.
    s.busy.value = true;
    await s.actions.discard('ses_a', [{ turn: 'msg_u1', path: 'src/a.ts', subagentToo: true }]);
    expect(s.ui.infos).toHaveLength(1);
    expect(s.ui.warnings).toHaveLength(1);
  });
});

describe('ReviewActions.accept (SPEC-CHG-05, decision 5 of #16)', () => {
  it('sets accepted for unreviewed changes of ended turns only; never for a discarded one', async () => {
    const s = setup();
    s.stateOf.set('msg_u1 gone.ts', 'discarded');
    s.running.add('msg_u2');
    await s.actions.accept('ses_a', [
      { turn: 'msg_u1', path: 'a.ts' },
      { turn: 'msg_u1', path: 'gone.ts' },
      { turn: 'msg_u2', path: 'b.ts' },
    ]);
    expect(s.states).toEqual([{ turn: 'msg_u1', files: new Map([['a.ts', 'accepted']]) }]);
    expect(s.files.reads).toEqual([]);
    expect(s.files.writes).toEqual([]);
  });

  it('30 quick Accept clicks give at most 2 metadata writes', async () => {
    let metadata: Json = {};
    const updates: Json[] = [];
    let waiting: (() => void)[] = [];
    const wait = () => {
      const now = waiting;
      waiting = [];
      for (const resolve of now) resolve();
    };
    const writer = new MetadataWriter(() => ({
      session: () => Promise.resolve({ id: 'ses_a', metadata }),
      updateSession: (_id: string, body: { metadata?: unknown }) => {
        updates.push(body.metadata as Json);
        return new Promise<void>((resolve) => {
          waiting.push(() => {
            metadata = body.metadata as Json;
            resolve();
          });
        });
      },
    }));
    const states = new ReviewStates(writer);
    const s = setup();
    const actions = new ReviewActions({
      source: {
        patches: () => Promise.resolve(undefined),
        setStates: (sessionID, turn, files) => states.set(sessionID, turn, 1, files),
        stateOf: () => 'unreviewed',
        running: () => false,
        laterTurns: () => [],
      },
      store: { session: () => ({ directory: '/ws' }), messages: () => [], treeBusy: () => false },
      client: () => undefined,
      files: s.files,
      ui: s.ui,
      log: { info: vi.fn(), debug: vi.fn(), warn: vi.fn() },
      t,
    });
    const clicks: Promise<void>[] = [];
    clicks.push(actions.accept('ses_a', [{ turn: 'msg_u1', path: 'f0.ts' }]));
    // The first write is on its way; the other 29 come while it runs.
    await flush();
    for (let index = 1; index < 30; index++) {
      clicks.push(actions.accept('ses_a', [{ turn: 'msg_u1', path: `f${String(index)}.ts` }]));
    }
    for (let round = 0; round < 5; round++) {
      wait();
      await flush();
    }
    await Promise.all(clicks);
    expect(updates.length).toBeLessThanOrEqual(2);
    const review = (
      metadata as { 'vscodeExt.review'?: { turns?: Record<string, { files: object }> } }
    )['vscodeExt.review'];
    expect(Object.keys(review?.turns?.msg_u1?.files ?? {})).toHaveLength(30);
  });
});

describe('Discard all and Undo with the real review manager and states (#293)', () => {
  let n = 0;
  const ev = (type: string, data: Json): ApiEvent => {
    n++;
    return { type, id: `evt_${String(n)}`, created: 1_000 + n, data, raw: {} };
  };
  const KEY = 'msg_u1\u0001msg_u2';
  const silent = { debug: vi.fn(), warn: vi.fn(), info: vi.fn() };

  /** A session whose task U1..U2 both changed `p.ts`, the real manager and states, a fake disk. */
  async function realSetup() {
    const store = new SessionStore(silent);
    const apply = (...events: ApiEvent[]) => {
      for (const event of events) store.applyEvent(event);
    };
    apply(ev('session.created', { sessionID: 'ses_a', location: { directory: '/ws' } }));
    const states = new ReviewStates({
      update: (sessionID, change) =>
        Promise.resolve().then(() => {
          const next = change(store.session(sessionID)?.metadata ?? {});
          if (next !== undefined) {
            apply(ev('session.metadata.updated', { sessionID, metadata: next }));
          }
        }),
    });
    const manager = new ReviewManager({
      states,
      store,
      client: () => ({
        sessionDiff: () =>
          Promise.resolve([
            {
              file: 'p.ts',
              status: 'modified',
              additions: 1,
              deletions: 1,
              patch: gitPatch('p.ts', 'old\n', 'agent\n'),
            },
          ]),
        messages: () => Promise.resolve([]),
      }),
      log: silent,
      maxTextBytes: () => maxTextBytes(undefined),
    });
    manager.tasks = {
      has: (_id, from, to) => from === 'msg_u1' && to === 'msg_u2',
      unlisted: () => new Set(),
    };
    for (const user of ['msg_u1', 'msg_u2']) {
      apply(
        ev('session.inbox.enqueued', {
          sessionID: 'ses_a',
          inboxID: user,
          item: { type: 'user', payload: { text: 'go' }, delivery: 'steer' },
        }),
        ev('session.execution.started', { sessionID: 'ses_a' }),
        ev('session.inbox.delivered', { sessionID: 'ses_a', inboxID: user }),
        ev('session.step.ended', {
          sessionID: 'ses_a',
          assistantMessageID: `msg_a${user}`,
          finish: 'stop',
          cost: 0,
          tokens: {},
          snapshot: `snap${user}`,
          files: ['p.ts'],
        }),
        ev('session.execution.succeeded', { sessionID: 'ses_a' }),
      );
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
    }
    const files = new FakeFiles();
    files.disk.set('/ws/p.ts', 'agent\n');
    const ui = new FakeUi();
    const actions = new ReviewActions({
      source: {
        patches: () => Promise.resolve(patchesOf('p.ts', 'old\n', 'agent\n')),
        setStates: (sessionID, turn, changed, options) =>
          manager.setStates(sessionID, turn, changed, options),
        stateOf: (sessionID, turn, path) => manager.stateOf(sessionID, turn, path),
        statesBefore: (sessionID, turn, path) => manager.statesBefore(sessionID, turn, path),
        restoreStates: (sessionID, entries) => manager.restoreStates(sessionID, entries),
        running: (sessionID, turn) => manager.running(sessionID, turn),
        laterTurns: (sessionID, turn, path) => manager.laterTurns(sessionID, turn, path),
      },
      store: {
        session: () => ({ directory: '/ws' }),
        messages: () => [{ id: 'msg_u1' }, { id: 'msg_u2' }],
        treeBusy: () => false,
      },
      client: () => ({ synthetic: () => Promise.resolve({}) }),
      files,
      ui,
      log: silent,
      t,
    });
    const at = (turn: string) => manager.statesOf('ses_a', turn)('p.ts');
    const undo = async () => {
      ui.infos.at(-1)?.answer('Undo');
      await vi.advanceTimersByTimeAsync(10);
    };
    return { manager, actions, files, ui, at, undo };
  }

  it('Accept all, Discard all, Undo: the task row and both turns are accepted again, the file is back', async () => {
    vi.useFakeTimers();
    const env = await realSetup();
    try {
      await env.manager.setStates('ses_a', KEY, new Map([['p.ts', 'accepted']]));
      expect([env.at(KEY), env.at('msg_u1'), env.at('msg_u2')]).toEqual([
        'accepted',
        'accepted',
        'accepted',
      ]);
      await env.actions.discard('ses_a', [{ turn: KEY, path: 'p.ts' }], { batch: { skipped: [] } });
      expect(env.files.disk.get('/ws/p.ts')).toBe('old\n');
      expect([env.at(KEY), env.at('msg_u1'), env.at('msg_u2')]).toEqual([
        'discarded',
        'discarded',
        'discarded',
      ]);
      await env.undo();
      expect(env.files.disk.get('/ws/p.ts')).toBe('agent\n');
      expect([env.at(KEY), env.at('msg_u1'), env.at('msg_u2')]).toEqual([
        'accepted',
        'accepted',
        'accepted',
      ]);
    } finally {
      env.manager.dispose();
      vi.useRealTimers();
    }
  });

  it('M1: U1 accepted on its row, U2 not: Discard all, Undo: U1 stays accepted, U2 and the task row are open again', async () => {
    vi.useFakeTimers();
    const env = await realSetup();
    try {
      await env.manager.setStates('ses_a', 'msg_u1', new Map([['p.ts', 'accepted']]));
      expect(env.at(KEY)).toBe('unreviewed');
      await env.actions.discard('ses_a', [{ turn: KEY, path: 'p.ts' }], { batch: { skipped: [] } });
      expect(env.at(KEY)).toBe('discarded');
      await env.undo();
      expect(env.files.disk.get('/ws/p.ts')).toBe('agent\n');
      expect([env.at('msg_u1'), env.at('msg_u2'), env.at(KEY)]).toEqual([
        'accepted',
        'unreviewed',
        'unreviewed',
      ]);
    } finally {
      env.manager.dispose();
      vi.useRealTimers();
    }
  });
});

describe("a reverted task's row (#322, review 1 B1): a conflict writes nothing, no restore", () => {
  const NOT =
    'a.ts is not discarded: it changed since, and the revert may have taken this change out already.';
  /** The subagent's change of a task row whose root's revert is staged. */
  const child = (reverted: boolean) => [
    {
      session: 'ses_c1',
      turn: 'msg_v1',
      path: 'src/a.ts',
      ...(reverted ? { reverted: true as const } : {}),
    },
  ];

  it('the main session wrote first (P8): the revert put the file back to before the task; Discard writes nothing, keeps the state, names the file', async () => {
    const s = setup();
    s.turnSessions.set('msg_v1', 'ses_c1');
    s.patches.set('msg_u1 src/a.ts', patchesOf('src/a.ts', 'a\n', 'a\nr\nc\n'));
    s.patches.set('msg_v1 src/a.ts', patchesOf('src/a.ts', 'a\nr\n', 'a\nr\nc\n'));
    s.files.disk.set('/ws/src/a.ts', 'a\n');
    await s.actions.discard('ses_a', child(true));
    expect(s.files.disk.get('/ws/src/a.ts')).toBe('a\n');
    expect(s.files.writes).toEqual([]);
    expect(s.ui.confirms).toEqual([]);
    expect(s.ui.warnings).toEqual([NOT]);
    expect(s.stateOf.get('msg_v1 src/a.ts')).toBeUndefined();
    expect(s.notes).toEqual([]);
    // Without `reverted` (a task no revert took back), the restore is offered as before: it would
    // write the main session's reverted change `r` back.
    s.ui.confirmAnswer = false;
    await s.actions.discard('ses_a', child(false));
    expect(s.ui.confirms).toHaveLength(1);
    expect(s.files.writes).toEqual([]);
  });

  it('only the subagent wrote: a file the revert left with its change is discarded as ever; one that changed since is not written; one the revert put back is discarded with nothing to write', async () => {
    const s = setup();
    s.turnSessions.set('msg_v1', 'ses_c1');
    s.patches.set('msg_v1 src/a.ts', patchesOf('src/a.ts', 'a\n', 'a\nc\n'));
    // A background subagent's write after the main session's step: the revert left it.
    s.files.disk.set('/ws/src/a.ts', 'a\nc\n');
    await s.actions.discard('ses_a', child(true));
    expect(s.files.disk.get('/ws/src/a.ts')).toBe('a\n');
    expect(s.stateOf.get('msg_v1 src/a.ts')).toBe('discarded');
    expect(s.ui.confirms).toEqual([]);
    // The file changed since in a way the change cannot be taken out of: nothing is written.
    const t2 = setup();
    t2.turnSessions.set('msg_v1', 'ses_c1');
    t2.patches.set('msg_v1 src/a.ts', patchesOf('src/a.ts', 'a\n', 'a\nc\n'));
    t2.files.disk.set('/ws/src/a.ts', 'z\n');
    await t2.actions.discard('ses_a', child(true));
    expect(t2.files.disk.get('/ws/src/a.ts')).toBe('z\n');
    expect(t2.files.writes).toEqual([]);
    expect(t2.ui.confirms).toEqual([]);
    expect(t2.ui.warnings).toEqual([NOT]);
    expect(t2.stateOf.get('msg_v1 src/a.ts')).toBeUndefined();
    // Review 2, N-a: the revert put the file back to before the subagent's change (its step named
    // it): nothing to write, and the change counts as discarded.
    const t3 = setup();
    t3.turnSessions.set('msg_v1', 'ses_c1');
    t3.patches.set('msg_v1 src/a.ts', patchesOf('src/a.ts', 'a\n', 'a\nc\n'));
    t3.files.disk.set('/ws/src/a.ts', 'a\n');
    await t3.actions.discard('ses_a', child(true));
    expect(t3.files.disk.get('/ws/src/a.ts')).toBe('a\n');
    expect(t3.files.writes).toEqual([]);
    expect(t3.ui.confirms).toEqual([]);
    expect(t3.ui.warnings).toEqual([]);
    expect(t3.stateOf.get('msg_v1 src/a.ts')).toBe('discarded');
    // Nothing was written, so no session is told (as for any file already back to before).
    expect(t3.notes).toEqual([]);
  });

  it("Discard in the subagent's own chat (review 2, R2-M1): a change inside a reverted task's source writes nothing on a conflict, no restore", async () => {
    const s = setup();
    s.turnSessions.set('msg_v1', 'ses_c1');
    s.patches.set('msg_v1 src/a.ts', patchesOf('src/a.ts', 'a\nr\n', 'a\nr\nc\n'));
    // The main session's revert (staged or committed) put the file back to before the task.
    s.files.disk.set('/ws/src/a.ts', 'a\n');
    await s.actions.discard('ses_c1', [{ turn: 'msg_v1', path: 'src/a.ts', reverted: true }]);
    expect(s.files.writes).toEqual([]);
    expect(s.files.disk.get('/ws/src/a.ts')).toBe('a\n');
    expect(s.ui.confirms).toEqual([]);
    expect(s.ui.warnings).toEqual([NOT]);
    expect(s.stateOf.get('msg_v1 src/a.ts')).toBeUndefined();
    expect(s.notes).toEqual([]);
  });
});

describe('outOfFile: a subagent change of a reverted task that is no longer in its file (#332)', () => {
  const path = 'src/a.ts';

  it('the main session wrote first, then a foreground subagent (P8): the revert put the file back to before the task', () => {
    const root = patchesOf(path, 'a\n', 'a\nr\nc\n');
    const child = patchesOf(path, 'a\nr\n', 'a\nr\nc\n');
    expect(outOfFile(child, root, text('a\n'))).toBe(true);
    // Without the main session's change it cannot be told: still there (over-mark).
    expect(outOfFile(child, undefined, text('a\n'))).toBe(false);
  });

  it('only the subagent wrote: the file is its "before" side; also an added file that is gone', () => {
    expect(outOfFile(patchesOf(path, 'a\n', 'a\nc\n'), undefined, text('a\n'))).toBe(true);
    expect(outOfFile(patchesOf(path, null, 'x\n'), undefined, MISSING)).toBe(true);
    // A file the main session added and the subagent changed: the revert deleted it.
    expect(
      outOfFile(patchesOf(path, 'a\n', 'a\nc\n'), patchesOf(path, null, 'a\nc\n'), MISSING),
    ).toBe(true);
  });

  it('still in the file: a subagent write before the main session’s step (in its "before" side), a write after the revert, a user’s edit, unsaved changes', () => {
    const child = patchesOf(path, 'a\n', 'a\nc\n');
    // The main session's step started after the subagent's write: the revert restores that.
    expect(outOfFile(child, patchesOf(path, 'a\nc\n', 'a\nc\nr\n'), text('a\nc\n'))).toBe(false);
    // The main session's change starts before the task, but the file has the subagent's lines.
    expect(outOfFile(child, patchesOf(path, 'a\n', 'a\nc\nr\n'), text('a\nc\n'))).toBe(false);
    const root = patchesOf(path, 'a\n', 'a\nr\nc\n');
    const foreground = patchesOf(path, 'a\nr\n', 'a\nr\nc\n');
    expect(outOfFile(foreground, root, text('a\nc\n'))).toBe(false);
    expect(outOfFile(foreground, root, text('z\n'))).toBe(false);
    expect(outOfFile(foreground, root, text('a\n', true))).toBe(false);
    expect(outOfFile(foreground, root, MISSING)).toBe(false);
  });

  it('a background subagent’s write after the main session’s step is out too: the revert put the file back to before the step', () => {
    // The main session wrote `r`, then a background subagent wrote `c` after it (not in the root's
    // range): the revert to before the task overwrote both.
    const root = patchesOf(path, 'a\n', 'a\nr\n');
    const background = patchesOf(path, 'a\nr\n', 'a\nr\nc\n');
    expect(outOfFile(background, root, text('a\n'))).toBe(true);
  });

  it('only lines not found count as out (review 1 of #338, N1): found twice (`ambiguous`) or a spent search (`searchLimit`) stays', () => {
    const numbered = '1\n2\n3\n4\n5\n6\n7\n8\n';
    // Its "after" lines with their context: 2, 3, 4, c, 5, 6, 7 (not at the file's start or end).
    const child = patchesOf(path, numbered, '1\n2\n3\n4\nc\n5\n6\n7\n8\n');
    const block = '2\n3\n4\nc\n5\n6\n7\n';
    // noMatch: not in the file at all.
    const none = 'z\n'.repeat(20);
    expect(outOfFile(child, patchesOf(path, none, `${none}r\n`), text(none))).toBe(true);
    // ambiguous: the lines stand twice in the file, both away from their place.
    const twice = `z\nz\nz\nz\n${block}y\n${block}w\n`;
    expect(outOfFile(child, patchesOf(path, twice, `${twice}r\n`), text(twice))).toBe(false);
    // searchLimit: the same file as the noMatch one, with a budget spent at the first compare.
    expect(
      outOfFile(child, patchesOf(path, none, `${none}r\n`), text(none), {
        ...DISCARD_LIMITS,
        maxWork: 1,
      }),
    ).toBe(false);
    // applied: the lines are there once, so the change is still in the file.
    const once = `z\nz\nz\nz\n${block}w\n`;
    expect(outOfFile(child, patchesOf(path, once, `${once}r\n`), text(once))).toBe(false);
  });

  it('what cannot be told stays: a binary or truncated change, no patch, a link, a file not read', () => {
    const root = patchesOf(path, 'a\n', 'a\nr\nc\n');
    const child = patchesOf(path, 'a\nr\n', 'a\nr\nc\n');
    expect(outOfFile(patchesOf(path, 'a\n', 'a\nc\n', { binary: true }), root, text('a\n'))).toBe(
      false,
    );
    expect(
      outOfFile(patchesOf(path, 'a\n', 'a\nc\n', { truncated: true }), root, text('a\n')),
    ).toBe(false);
    const bare: ChangePatches = { change: child.change, final: true };
    expect(outOfFile(bare, root, text('a\n'))).toBe(false);
    expect(outOfFile(child, root, { state: 'link' })).toBe(false);
    expect(outOfFile(child, root, { state: 'unreadable' })).toBe(false);
    // The main session's change of another path is no help.
    expect(outOfFile(child, patchesOf('src/b.ts', 'a\n', 'a\nr\nc\n'), text('a\n'))).toBe(false);
  });

  it('a very long file and a very long line: the same answer', () => {
    const long = `${'x'.repeat(100_000)}\n`;
    const many = lines(5_000).join('');
    expect(
      outOfFile(
        patchesOf(path, `${long}r\n`, `${long}r\nc\n`),
        patchesOf(path, long, `${long}r\nc\n`),
        text(long),
      ),
    ).toBe(true);
    expect(
      outOfFile(
        patchesOf(path, `${many}r\n`, `${many}r\nc\n`),
        patchesOf(path, many, `${many}r\nc\n`),
        text(`${many}c\n`),
      ),
    ).toBe(false);
  });

  it('ReviewActions.outOfFile reads each file under the main session’s folder; 0, 1 and n changes; nothing is written', async () => {
    const s = setup();
    s.turnSessions.set('msg_v1', 'ses_c1');
    s.patches.set('msg_u1 src/a.ts', patchesOf('src/a.ts', 'a\n', 'a\nr\nc\n'));
    s.patches.set('msg_v1 src/a.ts', patchesOf('src/a.ts', 'a\nr\n', 'a\nr\nc\n'));
    s.patches.set('msg_v1 src/b.ts', patchesOf('src/b.ts', 'b\n', 'b\nc\n'));
    s.files.disk.set('/ws/src/a.ts', 'a\n');
    s.files.disk.set('/ws/src/b.ts', 'b\nc\n');
    expect(await s.actions.outOfFile('ses_a', 'msg_u1', [])).toEqual([]);
    const ref = (one: string) => ({ session: 'ses_c1', turn: 'msg_v1', path: one });
    expect(await s.actions.outOfFile('ses_a', 'msg_u1', [ref('src/a.ts')])).toEqual([true]);
    expect(
      await s.actions.outOfFile('ses_a', 'msg_u1', [
        ref('src/a.ts'),
        ref('src/b.ts'),
        ref('src/none.ts'),
        ref('../out.ts'),
      ]),
    ).toEqual([true, false, false, false]);
    expect(s.files.writes).toEqual([]);
    expect(s.notes).toEqual([]);
  });
});
