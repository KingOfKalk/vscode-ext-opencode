// SPEC-CHG-04, FR-CHG-02, -11 (#232): the native diff editor with the stand-in `vscode`. The URIs
// of the "before" side (their shape, a round trip of awkward paths), the content provider (only a
// change the review manager lists, never a file; binary, truncated, not UTF-8, CRLF, no newline at
// the end, a BOM, empty files), its refresh, and Open diff and Open all (modified, added, deleted, a
// file outside the workspace; 0, 1, 4 and 1,000 files, the cap of 500). Review 1 of #232: a path
// no URI can carry fails no batch, the Git root is looked up once, the counts are plural texts with
// locale numbers.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BEFORE_SCHEME,
  BeforeDocuments,
  beforeParts,
  type BeforeRef,
  type BeforeSource,
  DiffOpener,
  MAX_OPEN_ALL,
  MAX_URI_PATH,
  parseBefore,
  sideText,
} from '../../src/review/documents';
import type { Change, ChangePatches } from '../../src/review/manager';
import { hasBefore } from '../../src/review/sides';
import type { FileDiff } from '../../src/store/model';
import { mock, Uri } from './vscode-mock';

const SID = 'ses_d';
const TURN = 'msg_t1';

/** A git patch of a whole file, as OpenCode's diff without `context` sends it. */
function whole(path: string, before: string[], after: string[], tail = ''): string {
  const head = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n`;
  const lines = [...before.map((line) => `-${line}`), ...after.map((line) => `+${line}`)];
  return `${head}@@ -1,${String(before.length)} +1,${String(after.length)} @@\n${lines.join('\n')}\n${tail}`;
}

function fileDiff(path: string, extra: Partial<FileDiff> = {}): FileDiff {
  return {
    file: path,
    status: 'modified',
    additions: 1,
    deletions: 1,
    patch: whole(path, ['old'], ['new']),
    ...extra,
  };
}

function change(path: string, extra: Partial<Change> = {}): Change {
  return {
    path,
    kind: 'modified',
    added: 1,
    removed: 1,
    binary: false,
    truncated: false,
    ...extra,
  };
}

/** A fake review manager: the changes it lists, by path, with their whole patch. */
function source(listed: Record<string, { change?: Partial<Change>; whole?: FileDiff | null }>) {
  const listeners = new Set<(sessionID: string, turn: string) => void>();
  const patches = vi.fn(
    (sessionID: string, turn: string, path: string): Promise<ChangePatches | undefined> => {
      const entry = sessionID === SID && turn === TURN ? listed[path] : undefined;
      if (!entry) return Promise.resolve(undefined);
      const found: ChangePatches = { change: change(path, entry.change), final: true };
      const wholeDiff = entry.whole === undefined ? fileDiff(path) : entry.whole;
      if (wholeDiff) found.whole = wholeDiff;
      return Promise.resolve(found);
    },
  );
  const fake = {
    hasChange: vi.fn(
      (sessionID: string, turn: string, path: string) =>
        sessionID === SID && turn === TURN && path in listed,
    ),
    patches,
    wholeChanges: vi.fn((sessionID: string, turn: string) =>
      Promise.resolve(
        sessionID === SID && turn === TURN
          ? Object.entries(listed).map(([path, entry]) => change(path, entry.change))
          : undefined,
      ),
    ),
    onDidChange: (listener: (sessionID: string, turn: string) => void) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    fire: (sessionID: string, turn: string) => {
      for (const listener of listeners) listener(sessionID, turn);
    },
  };
  return fake;
}

const ref = (path: string, side: BeforeRef['side'] = 'before'): BeforeRef => ({
  sessionID: SID,
  turn: TURN,
  path,
  side,
});

const uriOf = (path: string, side: BeforeRef['side'] = 'before') =>
  Uri.from(beforeParts(ref(path, side)));

beforeEach(() => {
  mock.reset();
});

describe('the URI of the "before" side (SPEC-CHG-04)', () => {
  it('round-trips a path with spaces, #, %, ?, non-ASCII and 260 characters; the path ends in the name', () => {
    const paths = [
      'src/a b.ts',
      'src/#1.ts',
      'src/100%.ts',
      'src/what?.ts',
      'src/&side=empty.ts',
      'src/ünï/日本語.ts',
      `src/${'x'.repeat(250)}.ts`,
      'a.ts',
    ];
    for (const path of paths) {
      const parts = beforeParts(ref(path));
      expect(parts.scheme).toBe(BEFORE_SCHEME);
      expect(parts.path).toBe(`/${path}`);
      expect(parts.path.endsWith(path.slice(path.lastIndexOf('/') + 1))).toBe(true);
      expect(parseBefore(parts)).toEqual(ref(path));
      expect(parseBefore(beforeParts(ref(path, 'empty')))).toEqual(ref(path, 'empty'));
    }
  });

  it('refuses any other shape: another scheme, no or a bad session, turn or side, an empty or too long path', () => {
    const good = beforeParts(ref('a.ts'));
    const bad = [
      { ...good, scheme: 'file' },
      { ...good, scheme: 'opencode-after' },
      { ...good, path: 'a.ts' },
      { ...good, path: '/' },
      { ...good, path: `/${'x'.repeat(MAX_URI_PATH + 1)}` },
      { ...good, query: '' },
      { ...good, query: 'turn=msg_t1&side=before' },
      { ...good, query: 'session=ses%20d&turn=msg_t1&side=before' },
      { ...good, query: 'session=ses_d&side=before' },
      { ...good, query: `session=ses_d&turn=${'t'.repeat(257)}&side=before` },
      { ...good, query: 'session=ses_d&turn=msg_t1' },
      { ...good, query: 'session=ses_d&turn=msg_t1&side=after' },
    ];
    for (const parts of bad) expect(parseBefore(parts), JSON.stringify(parts)).toBeUndefined();
    expect(parseBefore({ ...good, path: `/${'x'.repeat(MAX_URI_PATH)}` })?.path).toHaveLength(
      MAX_URI_PATH,
    );
  });
});

describe('sideText: the content provider serves only listed changes, from the patch (SPEC-CHG-04)', () => {
  it('a listed modified file: its content before the change, from the whole-file patch', async () => {
    const fake = source({
      'src/a.ts': {
        whole: fileDiff('src/a.ts', { patch: whole('src/a.ts', ['one', 'two'], ['one', 'three']) }),
      },
    });
    expect(await sideText(fake, uriOf('src/a.ts'))).toBe('one\ntwo\n');
    expect(fake.hasChange).toHaveBeenCalledWith(SID, TURN, 'src/a.ts');
  });

  it('an unknown session, turn or path, a typed URI of another shape, an evicted or dropped change: nothing', async () => {
    const fake = source({ 'a.ts': {} });
    expect(
      await sideText(
        fake,
        Uri.from({ ...beforeParts(ref('a.ts')), query: 'session=ses_x&turn=msg_t1&side=before' }),
      ),
    ).toBeUndefined();
    expect(
      await sideText(
        fake,
        Uri.from({ ...beforeParts(ref('a.ts')), query: 'session=ses_d&turn=msg_x&side=before' }),
      ),
    ).toBeUndefined();
    expect(await sideText(fake, uriOf('b.ts'))).toBeUndefined();
    expect(
      await sideText(fake, Uri.from({ scheme: BEFORE_SCHEME, path: '/etc/passwd' })),
    ).toBeUndefined();
    expect(fake.patches).not.toHaveBeenCalled();
    // Listed when asked, gone when read (dropped meanwhile): nothing.
    fake.hasChange.mockReturnValue(true);
    fake.patches.mockResolvedValueOnce(undefined);
    expect(await sideText(fake, uriOf('a.ts'))).toBeUndefined();
  });

  it('a binary, a truncated, a not UTF-8 change, and one without a whole read: nothing', async () => {
    const header = (path: string) =>
      `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n`;
    const fake = source({
      'bin.png': {
        change: { binary: true },
        whole: fileDiff('bin.png', { patch: '', additions: 0, deletions: 0 }),
      },
      'cut.ts': {
        change: { truncated: true },
        whole: fileDiff('cut.ts', { patch: header('cut.ts'), additions: 5 }),
      },
      'lossy.ts': {
        whole: fileDiff('lossy.ts', { patch: whole('lossy.ts', ['caf\uFFFD'], ['café']) }),
      },
      'none.ts': { whole: null },
    });
    for (const path of ['bin.png', 'cut.ts', 'lossy.ts', 'none.ts']) {
      expect(await sideText(fake, uriOf(path)), path).toBeUndefined();
    }
    expect(await sideText(fake, uriOf('bin.png', 'empty'))).toBeUndefined();
  });

  it('keeps CRLF, a BOM and a last line without line break as the patch has them', async () => {
    const fake = source({
      'crlf.ts': {
        whole: fileDiff('crlf.ts', { patch: whole('crlf.ts', ['a\r', 'b\r'], ['a\r', 'c\r']) }),
      },
      'bom.ts': {
        whole: fileDiff('bom.ts', {
          patch: whole('bom.ts', ['\uFEFFfirst', 'x'], ['\uFEFFfirst', 'y']),
        }),
      },
      'tail.ts': {
        whole: fileDiff('tail.ts', {
          patch: `diff --git a/tail.ts b/tail.ts\n--- a/tail.ts\n+++ b/tail.ts\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n`,
        }),
      },
    });
    expect(await sideText(fake, uriOf('crlf.ts'))).toBe('a\r\nb\r\n');
    expect(await sideText(fake, uriOf('bom.ts'))).toBe('\uFEFFfirst\nx\n');
    expect(await sideText(fake, uriOf('tail.ts'))).toBe('a\nb');
  });

  it('an added file: empty before; an empty added and an empty deleted file: empty; `empty` of a listed change: empty', async () => {
    const header = (path: string) => `diff --git a/${path} b/${path}\nnew file mode 100644\n`;
    const fake = source({
      'new.ts': {
        change: { kind: 'added' },
        whole: fileDiff('new.ts', { status: 'added', patch: whole('new.ts', [], ['x']) }),
      },
      'empty.ts': {
        change: { kind: 'added', added: 0, removed: 0 },
        whole: fileDiff('empty.ts', {
          status: 'added',
          additions: 0,
          deletions: 0,
          patch: header('empty.ts'),
        }),
      },
      'gone.ts': {
        change: { kind: 'deleted', added: 0, removed: 0 },
        whole: fileDiff('gone.ts', {
          status: 'deleted',
          additions: 0,
          deletions: 0,
          patch: header('gone.ts'),
        }),
      },
      'old.ts': {
        change: { kind: 'deleted' },
        whole: fileDiff('old.ts', { status: 'deleted', patch: whole('old.ts', ['x', 'y'], []) }),
      },
    });
    expect(await sideText(fake, uriOf('new.ts'))).toBe('');
    expect(await sideText(fake, uriOf('new.ts', 'empty'))).toBe('');
    expect(await sideText(fake, uriOf('empty.ts'))).toBe('');
    expect(await sideText(fake, uriOf('gone.ts'))).toBe('');
    expect(await sideText(fake, uriOf('old.ts'))).toBe('x\ny\n');
    expect(await sideText(fake, uriOf('old.ts', 'empty'))).toBe('');
  });

  it('hasBefore: what the list marks as noBefore (truncated, not UTF-8), without parsing a plain patch', () => {
    expect(hasBefore(fileDiff('a.ts'))).toBe(true);
    expect(
      hasBefore(fileDiff('a.ts', { status: 'added', patch: '', additions: 0, deletions: 0 })),
    ).toBe(true);
    expect(hasBefore(fileDiff('a.ts', { patch: '', additions: 0, deletions: 0 }))).toBe(false);
    expect(hasBefore(fileDiff('a.ts', { patch: 'diff --git a/a.ts b/a.ts\n', additions: 3 }))).toBe(
      false,
    );
    expect(
      hasBefore(
        fileDiff('a.ts', {
          status: 'deleted',
          patch: 'diff --git a/a.ts b/a.ts\n',
          additions: 0,
          deletions: 0,
        }),
      ),
    ).toBe(true);
    expect(hasBefore(fileDiff('a.ts', { patch: whole('a.ts', ['\uFFFD'], ['x']) }))).toBe(false);
    // U+FFFD only after the change: the "before" side is fine.
    expect(hasBefore(fileDiff('a.ts', { patch: whole('a.ts', ['x'], ['\uFFFD']) }))).toBe(true);
  });
});

describe('BeforeDocuments: the provider and its refresh', () => {
  it('serves the text, else "This change is no longer available.", also when the read throws', async () => {
    const fake = source({ 'a.ts': {} });
    const documents = new BeforeDocuments(fake, () => []);
    expect(await documents.provideTextDocumentContent(uriOf('a.ts') as never)).toBe('old\n');
    expect(await documents.provideTextDocumentContent(uriOf('b.ts') as never)).toBe(
      'This change is no longer available.',
    );
    fake.patches.mockRejectedValueOnce(new Error('boom'));
    expect(await documents.provideTextDocumentContent(uriOf('a.ts') as never)).toBe(
      'This change is no longer available.',
    );
    documents.dispose();
  });

  it('a turn that changed reads its open documents again, no other', () => {
    const fake = source({ 'a.ts': {} });
    const open = [
      uriOf('a.ts'),
      uriOf('b.ts', 'empty'),
      Uri.from({ ...beforeParts(ref('a.ts')), query: 'session=ses_d&turn=msg_other&side=before' }),
      Uri.file('/work/a.ts'),
    ];
    const documents = new BeforeDocuments(fake, () => open as never);
    const fired: string[] = [];
    documents.onDidChange((uri) => fired.push(uri.toString()));
    fake.fire(SID, TURN);
    expect(fired).toEqual([open[0]?.toString(), open[1]?.toString()]);
    fired.length = 0;
    fake.fire('ses_other', TURN);
    expect(fired).toEqual([]);
    documents.dispose();
    fake.fire(SID, TURN);
    expect(fired).toEqual([]);
  });
});

describe('Open diff and Open all (SPEC-CHG-04, FR-CHG-02, -11)', () => {
  function opener(
    listed: Parameters<typeof source>[0],
    files: {
      root?: string | undefined;
      outside?: ReadonlySet<string>;
      gone?: ReadonlySet<string>;
    } = {},
  ) {
    const fake = source(listed);
    const execute = vi.fn<(...args: unknown[]) => Promise<unknown>>(() =>
      Promise.resolve(undefined),
    );
    const resolve = vi.fn((root: string, path: string) =>
      Promise.resolve(
        files.outside?.has(path) === true
          ? undefined
          : { file: `${root}/${path}`, exists: files.gone?.has(path) !== true },
      ),
    );
    const root = vi.fn(() => Promise.resolve('root' in files ? files.root : '/work'));
    const resolver = vi.fn((at: string) => Promise.resolve((path: string) => resolve(at, path)));
    const diffs = new DiffOpener({
      source: fake,
      directory: (sessionID) => (sessionID === SID ? '/work/pkg' : undefined),
      files: { root, resolver },
      log: { debug: vi.fn() },
      execute,
    });
    return { diffs, execute, resolve, root, resolver, fake };
  }

  const args = (execute: ReturnType<typeof opener>['execute'], index = 0) =>
    (execute.mock.calls[index] ?? []).map((arg) => (arg instanceof Uri ? arg.toString() : arg));

  // SPEC-CHG-04 AC-1
  it('modified: the content before against the file, titled "<name> (before agent change) ↔ current", beside the chat editor', async () => {
    const { diffs, execute } = opener({ 'src/a.ts': {} });
    await diffs.openDiff(SID, TURN, 'src/a.ts', 2);
    expect(args(execute)).toEqual([
      'vscode.diff',
      uriOf('src/a.ts').toString(),
      '/work/src/a.ts',
      'a.ts (before agent change) ↔ current',
      { preview: true, viewColumn: 2 },
    ]);
    expect(mock.notifications).toEqual([]);
  });

  it('added: an empty left side; deleted: an empty right side, or the file when it exists again', async () => {
    const { diffs, execute } = opener(
      {
        'new.ts': { change: { kind: 'added' } },
        'old.ts': { change: { kind: 'deleted' } },
        'back.ts': { change: { kind: 'deleted' } },
      },
      { gone: new Set(['old.ts']) },
    );
    await diffs.openDiff(SID, TURN, 'new.ts');
    await diffs.openDiff(SID, TURN, 'old.ts');
    await diffs.openDiff(SID, TURN, 'back.ts');
    expect(args(execute, 0).slice(1, 3)).toEqual([
      uriOf('new.ts', 'empty').toString(),
      '/work/new.ts',
    ]);
    expect(args(execute, 1).slice(1, 3)).toEqual([
      uriOf('old.ts').toString(),
      uriOf('old.ts', 'empty').toString(),
    ]);
    expect(args(execute, 2).slice(1, 3)).toEqual([uriOf('back.ts').toString(), '/work/back.ts']);
    expect(args(execute, 0)[4]).toEqual({ preview: true });
  });

  it('refuses with a message: a file outside the workspace folders or without a Git root, a binary one, no "before" side, a change it does not list', async () => {
    const { diffs, execute } = opener(
      {
        'out.ts': {},
        'bin.png': { change: { binary: true } },
        'cut.ts': { change: { noBefore: true } },
        'failed.ts': { whole: null },
      },
      { outside: new Set(['out.ts']) },
    );
    await diffs.openDiff(SID, TURN, 'out.ts');
    await diffs.openDiff(SID, TURN, 'bin.png');
    await diffs.openDiff(SID, TURN, 'cut.ts');
    await diffs.openDiff(SID, TURN, 'failed.ts');
    await diffs.openDiff(SID, TURN, 'unknown.ts');
    await diffs.openDiff('ses_other', TURN, 'out.ts');
    expect(execute).not.toHaveBeenCalled();
    expect(mock.notifications.map(({ kind, message }) => [kind, message])).toEqual([
      ['warning', 'This file is not in a workspace folder, so its diff does not open.'],
      ['info', 'Binary file: no diff.'],
      ['info', 'The content before this change is not available.'],
      ['info', 'The content before this change is not available.'],
      ['info', 'This change is no longer available.'],
      ['info', 'This change is no longer available.'],
    ]);
    mock.notifications.length = 0;
    const noRoot = opener({ 'a.ts': {} }, { root: undefined });
    await noRoot.diffs.openDiff(SID, TURN, 'a.ts');
    expect(noRoot.execute).not.toHaveBeenCalled();
    expect(mock.notifications[0]?.message).toBe(
      'This file is not in a workspace folder, so its diff does not open.',
    );
  });

  const many = (n: number) =>
    Object.fromEntries(Array.from({ length: n }, (_, index) => [`f${String(index)}.ts`, {}]));

  // SPEC-CHG-04 AC-2
  it('Open all of 1 and 4 files: one multi-file diff editor, [file, before, after] each, no message', async () => {
    for (const n of [1, 4]) {
      mock.reset();
      const { diffs, execute } = opener(many(n));
      await diffs.openAll(SID, TURN);
      expect(execute).toHaveBeenCalledTimes(1);
      const [command, title, list] = execute.mock.calls[0] ?? [];
      expect(command).toBe('vscode.changes');
      expect(title).toBe('Changes by the agent');
      expect((list as Uri[][]).map((row) => row.map(String))).toEqual(
        Array.from({ length: n }, (_, index) => [
          `/work/f${String(index)}.ts`,
          uriOf(`f${String(index)}.ts`).toString(),
          `/work/f${String(index)}.ts`,
        ]),
      );
      expect(mock.notifications).toEqual([]);
    }
  });

  it('Open all of 1,000 files opens 500 and says so; the lookups stop there', async () => {
    const { diffs, execute, resolve } = opener(many(1_000));
    await diffs.openAll(SID, TURN);
    expect((execute.mock.calls[0]?.[2] as unknown[]).length).toBe(MAX_OPEN_ALL);
    expect(resolve.mock.calls.length).toBeLessThan(520);
    // A plural text with numbers as the locale writes them (review 1).
    expect(mock.notifications.map((n) => n.message)).toEqual(['Opened 500 of 1,000 files.']);
  });

  it('Open all looks up the Git root and the workspace folders once: 0, 1, 4 and 1,000 files (review 1)', async () => {
    for (const n of [0, 1, 4, 1_000]) {
      mock.reset();
      const { diffs, root, resolver, resolve } = opener(many(n));
      await diffs.openAll(SID, TURN);
      expect(root, String(n)).toHaveBeenCalledTimes(Math.min(n, 1));
      expect(resolver, String(n)).toHaveBeenCalledTimes(Math.min(n, 1));
      expect(resolve.mock.calls.length, String(n)).toBeGreaterThanOrEqual(
        Math.min(n, MAX_OPEN_ALL),
      );
    }
  });

  it('a change path no URI can carry (a leading `/`) fails no batch: Open all leaves it out and counts it, Open diff refuses it (review 1)', async () => {
    const { diffs, execute } = opener({ 'a.ts': {}, '/abs.ts': {}, '//two.ts': {}, 'b.ts': {} });
    await diffs.openAll(SID, TURN);
    const list = (execute.mock.calls[0]?.[2] as Uri[][]).map((row) => String(row[0]));
    expect(list).toEqual(['/work/a.ts', '/work/b.ts']);
    expect(mock.notifications.map((n) => n.message)).toEqual(['Opened 2 of 4 files.']);
    mock.notifications.length = 0;
    await diffs.openDiff(SID, TURN, '/abs.ts');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(mock.notifications.map((n) => n.message)).toEqual([
      'This file is not in a workspace folder, so its diff does not open.',
    ]);
    // One such path among 1,000: the other 500 open.
    mock.reset();
    const large = opener({ '/abs.ts': {}, ...many(999) });
    await large.diffs.openAll(SID, TURN);
    expect((large.execute.mock.calls[0]?.[2] as unknown[]).length).toBe(MAX_OPEN_ALL);
    expect(mock.notifications.map((n) => n.message)).toEqual(['Opened 500 of 1,000 files.']);
  });

  it('Open all leaves out binary files, those without a "before" side and those outside the folders, and counts them', async () => {
    const { diffs, execute } = opener(
      {
        'a.ts': {},
        'bin.png': { change: { binary: true } },
        'cut.ts': { change: { noBefore: true } },
        // Added and truncated (past the 10 MB cap): its "before" side is empty, it opens (review 1).
        'new.ts': { change: { kind: 'added', truncated: true } },
        'out.ts': {},
      },
      { outside: new Set(['out.ts']) },
    );
    await diffs.openAll(SID, TURN);
    const list = (execute.mock.calls[0]?.[2] as Uri[][]).map((row) => String(row[0]));
    expect(list).toEqual(['/work/a.ts', '/work/new.ts']);
    expect(mock.notifications.map((n) => n.message)).toEqual(['Opened 2 of 5 files.']);
  });

  it('Open all with nothing to open, or of a turn it does not have: a message, nothing opens', async () => {
    const none = opener({ 'bin.png': { change: { binary: true } } });
    await none.diffs.openAll(SID, TURN);
    const empty = opener({});
    await empty.diffs.openAll(SID, TURN);
    await empty.diffs.openAll(SID, 'msg_other');
    expect(none.execute).not.toHaveBeenCalled();
    expect(empty.execute).not.toHaveBeenCalled();
    expect(mock.notifications.map((n) => n.message)).toEqual([
      'None of these files can be shown in a diff editor.',
      'None of these files can be shown in a diff editor.',
      'These changes are no longer available.',
    ]);
  });

  it("Open all of a task with subagents (#303): each set in its own session, a file once (the first set's), counted once", async () => {
    const { diffs, execute, fake } = opener(many(2));
    fake.wholeChanges.mockImplementation((sessionID: string, turn: string) =>
      Promise.resolve(
        sessionID === SID && turn === TURN
          ? [change('f0.ts'), change('f1.ts')]
          : sessionID === 'ses_c' && turn === 'msg_c1'
            ? [change('f0.ts'), change('child.ts')]
            : undefined,
      ),
    );
    await diffs.openAll(SID, TURN, [
      { sessionID: 'ses_c', key: 'msg_c1' },
      // A source whose set is gone adds nothing.
      { sessionID: 'ses_g', key: 'msg_g1' },
    ]);
    const [, , list] = execute.mock.calls[0] ?? [];
    // The subagent's session has no folder here: its own file is left out, and counted.
    expect((list as Uri[][]).map((row) => row[0]?.toString())).toEqual([
      '/work/f0.ts',
      '/work/f1.ts',
    ]);
    expect(mock.notifications.map((n) => n.message)).toEqual(['Opened 2 of 3 files.']);
  });
});

// A type check of the fake against what the documents need.
const _typed: BeforeSource = source({});
void _typed;
