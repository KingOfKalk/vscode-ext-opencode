// SPEC-CHG-01, SPEC-CHG-03, SPEC-CHG-05, SPEC-CHG-02 (FR-CHG-18), #226: the diff engine of the
// review (review/patch.ts). Patches are written as OpenCode's (jsdiff: `Index:`, `====`, `---`,
// `+++`) and git's; what OpenCode 2.4.x really sends is probed in #225.
import { describe, expect, it } from 'vitest';
import {
  BINARY_PROBE,
  classify,
  compact,
  DEFAULT_MAX_LENGTH,
  DEFAULT_MAX_LINES,
  DEFAULT_MAX_OFFSET,
  DEFAULT_MAX_WORK,
  type FilePatch,
  type Hunk,
  isBinary,
  isConfinedPath,
  limitsForTextSize,
  MAX_PATH_LENGTH,
  parsePatch,
  type PatchErrorCode,
  reverseApply,
  sides as sidesOf,
  wholeFile as wholeFileOf,
} from '../../src/review/patch';

const NO_NEWLINE = '\\ No newline at end of file';

/** Most patches here hold the whole file; `coverage` has tests of its own. */
const sides = (file: FilePatch) => sidesOf(file, { fullContext: true });
const wholeFile = (file: FilePatch) => wholeFileOf(file, { fullContext: true });

/** OpenCode's (jsdiff's) file header. */
const header = (file = 'a.txt') => `Index: ${file}\n${'='.repeat(67)}\n--- ${file}\n+++ ${file}\n`;

/** A one-hunk patch of the whole file from body lines with their prefixes (and markers). */
function full(body: readonly string[], file = 'a.txt'): string {
  let old = 0;
  let neu = 0;
  for (const line of body) {
    if (line.startsWith(' ') || line.startsWith('-')) old++;
    if (line.startsWith(' ') || line.startsWith('+')) neu++;
  }
  const start = (count: number) => (count > 0 ? 1 : 0);
  return `${header(file)}@@ -${start(old)},${old} +${start(neu)},${neu} @@\n${body.join('\n')}\n`;
}

/** Hunks back to text, with OpenCode's header. */
function format(hunks: readonly Hunk[], file = 'a.txt'): string {
  const out = [header(file).slice(0, -1)];
  for (const hunk of hunks) {
    out.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
    for (const line of hunk.lines) {
      out.push((line.kind === 'context' ? ' ' : line.kind === 'added' ? '+' : '-') + line.text);
      if (line.noNewline) out.push(NO_NEWLINE);
    }
  }
  return `${out.join('\n')}\n`;
}

function files(text: string): FilePatch[] {
  const result = parsePatch(text);
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function one(text: string): FilePatch {
  const parsed = files(text);
  expect(parsed).toHaveLength(1);
  const [file] = parsed;
  if (file === undefined) throw new Error('no file');
  return file;
}

function errorOf(text: unknown): PatchErrorCode | undefined {
  const result = parsePatch(text);
  return result.ok ? undefined : result.error.code;
}

function value<T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

/** `n` numbered lines. */
const numbered = (n: number, name = 'line') =>
  Array.from({ length: n }, (_, i) => `${name} ${i + 1}`);

/** A full-context body that replaces the lines at the given 0-based indexes. */
function replacing(lines: readonly string[], changed: ReadonlyMap<number, string>): string[] {
  const body: string[] = [];
  lines.forEach((line, index) => {
    const next = changed.get(index);
    if (next === undefined) body.push(` ${line}`);
    else body.push(`-${line}`, `+${next}`);
  });
  return body;
}

const text = (lines: readonly string[]) => lines.map((line) => `${line}\n`).join('');

function applied(result: ReturnType<typeof reverseApply>): string {
  if (result.status !== 'applied') throw new Error(JSON.stringify(result));
  return result.text;
}

/** A small deterministic random source (mulberry32), so a failure can be repeated. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('parsePatch: OpenCode and git patches (SPEC-CHG-01)', () => {
  it('reads 0 files from an empty text, and a file of 0 hunks from headers alone', () => {
    expect(files('')).toEqual([]);
    expect(files('\n')).toEqual([]);
    const empty = one(header());
    expect(empty.hunks).toEqual([]);
    expect(empty).toMatchObject({ oldPath: 'a.txt', newPath: 'a.txt', binary: false });
  });

  it('reads 1 hunk of jsdiff: paths, starts, counts, lines', () => {
    const file = one(full([' a', '-b', '+B', ' c'], 'src/x.ts'));
    expect(file).toEqual({
      oldPath: 'src/x.ts',
      newPath: 'src/x.ts',
      isNew: false,
      isDeleted: false,
      binary: false,
      hunks: [
        {
          oldStart: 1,
          oldLines: 3,
          newStart: 1,
          newLines: 3,
          section: '',
          lines: [
            { kind: 'context', text: 'a' },
            { kind: 'removed', text: 'b' },
            { kind: 'added', text: 'B' },
            { kind: 'context', text: 'c' },
          ],
        },
      ],
    });
  });

  it('reads jsdiff without `Index:` (two file names), with tab headers', () => {
    const file = one(
      `${'='.repeat(67)}\n--- old.txt\tbefore\n+++ new.txt\tafter\n@@ -1 +1 @@\n-x\n+y\n`,
    );
    expect(file.oldPath).toBe('old.txt');
    expect(file.newPath).toBe('new.txt');
    expect(file.hunks[0]).toMatchObject({ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 });
  });

  it("reads git's headers: prefixes, section, new, deleted, rename, binary", () => {
    const modified = one(
      'diff --git a/src/a.ts b/src/a.ts\nindex 83db48f..bf269f4 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -2,3 +2,3 @@ function f() {\n x\n-y\n+z\n w\n',
    );
    expect(modified).toMatchObject({ oldPath: 'src/a.ts', newPath: 'src/a.ts' });
    expect(modified.hunks[0]?.section).toBe('function f() {');

    const added = one(
      'diff --git a/n.txt b/n.txt\nnew file mode 100644\nindex 0000000..e69de29\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1,2 @@\n+a\n+b\n',
    );
    expect(added).toMatchObject({ isNew: true, isDeleted: false, newPath: 'n.txt' });
    expect(added.oldPath).toBeUndefined();

    const deleted = one(
      'diff --git a/d.txt b/d.txt\ndeleted file mode 100644\n--- a/d.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n',
    );
    expect(deleted).toMatchObject({ isNew: false, isDeleted: true, oldPath: 'd.txt' });

    const renamed = one(
      'diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n',
    );
    expect(renamed).toMatchObject({ renameFrom: 'old.ts', renameTo: 'new.ts', hunks: [] });

    const binary = files(
      'diff --git a/i.png b/i.png\nindex 1..2 100644\nBinary files a/i.png and b/i.png differ\n' +
        'diff --git a/j.png b/j.png\nnew file mode 100644\nGIT binary patch\nliteral 5\nMcmZ?wbYNfr0RRCA\n\nliteral 0\nKcmV+b0RR6000031\n\n' +
        'diff --git a/t.txt b/t.txt\n--- a/t.txt\n+++ b/t.txt\n@@ -1 +1 @@\n-a\n+b\n',
    );
    expect(binary.map((file) => [file.newPath, file.binary, file.hunks.length])).toEqual([
      ['i.png', true, 0],
      ['j.png', true, 0],
      ['t.txt', false, 1],
    ]);
  });

  it('reads n files (jsdiff joins them with a blank line), and bare hunks', () => {
    const two = files(`${full(['-a', '+b'], 'one.txt')}\n${full(['-c', '+d'], 'two.txt')}`);
    expect(two.map((file) => file.newPath)).toEqual(['one.txt', 'two.txt']);
    const bare = one('@@ -1,2 +1,2 @@\n a\n-b\n+c\n');
    expect(bare.oldPath).toBeUndefined();
    expect(bare.hunks).toHaveLength(1);
  });

  it('reads 50 hunks, and counts left out (`@@ -3 +3 @@`)', () => {
    const lines = numbered(1000);
    const changed = new Map(Array.from({ length: 50 }, (_, i) => [i * 20 + 10, `new ${i}`]));
    const fullFile = one(full(replacing(lines, changed)));
    const hunks = value(compact(fullFile.hunks));
    expect(hunks).toHaveLength(50);
    expect(one(format(hunks)).hunks).toEqual(hunks);

    const short = one('--- a\n+++ a\n@@ -3 +3 @@\n-x\n+y\n');
    expect(short.hunks[0]).toMatchObject({ oldStart: 3, oldLines: 1, newStart: 3, newLines: 1 });
  });

  it('reads a 50,000-line patch quickly', () => {
    const lines = numbered(50_000);
    const started = performance.now();
    const added = one(full(lines.map((line) => `+${line}`)));
    expect(added.hunks[0]?.lines).toHaveLength(50_000);
    expect(value(sides(added)).after).toBe(text(lines));
    expect(applied(reverseApply(text(lines), added))).toBe('');

    const changed = new Map(Array.from({ length: 50 }, (_, i) => [i * 1000 + 500, `new ${i}`]));
    const modified = one(full(replacing(lines, changed)));
    expect(value(compact(modified.hunks))).toHaveLength(50);
    const after = value(sides(modified)).after;
    expect(applied(reverseApply(after, modified))).toBe(text(lines));
    expect(value(wholeFile(modified))).toHaveLength(50_050);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('reads a line of 1 MB', () => {
    const long = 'x'.repeat(1024 * 1024);
    const file = one(full([` ${long}`, '-a', '+b', ` ${long}`]));
    const both = value(sides(file));
    expect(both.before).toBe(`${long}\na\n${long}\n`);
    expect(applied(reverseApply(both.after, file))).toBe(both.before);
    expect(value(compact(file.hunks))[0]?.lines[0]?.text).toHaveLength(1024 * 1024);
  });

  it('keeps CR: CRLF, LF and mixed lines, and a patch sent with CRLF line ends', () => {
    const mixed = one(full([' a\r', '-b\r', '+B', ' c']));
    expect(value(sides(mixed))).toEqual({ before: 'a\r\nb\r\nc\n', after: 'a\r\nB\nc\n' });

    const crlfPatch = `Index: w.txt\r\n${'='.repeat(67)}\r\n--- w.txt\r\n+++ w.txt\r\n@@ -1,2 +1,2 @@\r\n a\r\n-b\r\n+c\r\n`;
    const crlf = one(crlfPatch);
    expect(crlf.newPath).toBe('w.txt');
    expect(value(sides(crlf))).toEqual({ before: 'a\r\nb\r\n', after: 'a\r\nc\r\n' });
  });

  it('keeps a BOM, Unicode, surrogate pairs and lone surrogates as they are', () => {
    const file = one(full([' \uFEFFfirst', '-Grüße 😀', '+Grüße 🎉 \uD800', ' 中文']));
    const both = value(sides(file));
    expect(both.before).toBe('\uFEFFfirst\nGrüße 😀\n中文\n');
    expect(both.after).toBe('\uFEFFfirst\nGrüße 🎉 \uD800\n中文\n');
    expect(applied(reverseApply(both.after, file))).toBe(both.before);
  });

  it('reads `\\ No newline at end of file` on the old side, the new side and both', () => {
    const oldSide = one(full([' a', '-b', NO_NEWLINE, '+b']));
    expect(value(sides(oldSide))).toEqual({ before: 'a\nb', after: 'a\nb\n' });
    const newSide = one(full([' a', '-b', '+b', NO_NEWLINE]));
    expect(value(sides(newSide))).toEqual({ before: 'a\nb\n', after: 'a\nb' });
    const both = one(full(['-a', '+A', ' b', NO_NEWLINE]));
    expect(value(sides(both))).toEqual({ before: 'a\nb', after: 'A\nb' });
    const each = one(full([' a', '-b', NO_NEWLINE, '+c', NO_NEWLINE]));
    expect(value(sides(each))).toEqual({ before: 'a\nb', after: 'a\nc' });
    // Some tools translate the marker.
    const german = one(full(['-a', '+b', '\\ Kein Zeilenumbruch am Dateiende.']));
    expect(value(sides(german))).toEqual({ before: 'a\n', after: 'b' });
    expect(both.hunks[0]?.lines.at(-1)).toEqual({ kind: 'context', text: 'b', noNewline: true });
  });

  it.each<[string, unknown, PatchErrorCode]>([
    ['not a string', undefined, 'invalidInput'],
    ['null', null, 'invalidInput'],
    ['a number', 42, 'invalidInput'],
    ['an object', { patch: '' }, 'invalidInput'],
    ['a stray line', 'hello\n', 'unexpectedLine'],
    ['a hunk header without @@', '@@ -1,2 +1,2\n a\n', 'badHunkHeader'],
    ['letters in a hunk header', '@@ -a,1 +1,1 @@\n a\n', 'badHunkHeader'],
    ['a number of 10 digits', '@@ -1234567890 +1 @@\n-a\n+b\n', 'badHunkHeader'],
    ['a hunk of no lines', '@@ -1,0 +1,0 @@\n', 'badHunkHeader'],
    ['line 0 with lines in it', '@@ -0,1 +0,1 @@\n a\n', 'badHunkHeader'],
    ['a hunk cut short by the end', '@@ -1,3 +1,3 @@\n a\n b\n', 'hunkCount'],
    ['a hunk cut short by the next', '@@ -1,3 +1,3 @@\n a\n@@ -5 +5 @@\n-x\n+y\n', 'hunkCount'],
    ['an empty line when one side is complete', '@@ -1,2 +1 @@\n+x\n\n-b\n', 'hunkCount'],
    ['a line without a prefix', '@@ -1,2 +1,2 @@\n a\nb\n', 'hunkCount'],
    ['an old line past its count', '@@ -1,1 +1,2 @@\n a\n-b\n+c\n', 'hunkCount'],
    ['a line past the counts', '@@ -1 +1 @@\n-a\n+b\n c\n', 'unexpectedLine'],
    ['hunks overlapping', '@@ -1,2 +1,2 @@\n a\n-b\n+c\n@@ -2 +2 @@\n-x\n+y\n', 'hunkOrder'],
    ['hunks out of order', '@@ -5 +5 @@\n-a\n+b\n@@ -1 +1 @@\n-x\n+y\n', 'hunkOrder'],
    [
      'a start the hunks before do not explain',
      '@@ -1 +1,2 @@\n-a\n+b\n+c\n@@ -5 +5 @@\n-x\n+y\n',
      'hunkOrder',
    ],
    ['a first hunk shifted', '@@ -3 +4 @@\n-a\n+b\n', 'hunkOrder'],
    ['a marker first', '\\ No newline at end of file\n', 'noNewlineMisplaced'],
    ['a marker after a header', '@@ -1 +1 @@\n\\ No newline\n-a\n+b\n', 'noNewlineMisplaced'],
    ['two markers', '@@ -1 +1 @@\n-a\n+b\n\\ x\n\\ x\n', 'noNewlineMisplaced'],
    ['an old line after the old marker', '@@ -1,2 +1 @@\n-a\n\\ x\n-b\n+c\n', 'noNewlineMisplaced'],
    ['a context line after a marker', '@@ -1,2 +1,2 @@\n-a\n\\ x\n+b\n c\n', 'noNewlineMisplaced'],
    [
      'a hunk after a marker',
      '@@ -1 +1 @@\n-a\n+b\n\\ x\n@@ -3 +3 @@\n-c\n+d\n',
      'noNewlineMisplaced',
    ],
    ['--- without +++', '--- a\n@@ -1 +1 @@\n-a\n+b\n', 'badFileHeader'],
    ['/dev/null on both sides', '--- /dev/null\n+++ /dev/null\n', 'badFileHeader'],
    ['a new file with old lines', '--- /dev/null\n+++ b\n@@ -1 +1 @@\n-a\n+b\n', 'badFileHeader'],
    [
      'a deleted file with new lines',
      '--- a\n+++ /dev/null\n@@ -1 +1 @@\n-a\n+b\n',
      'badFileHeader',
    ],
    [
      'git headers after the hunks',
      'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\nnew file mode 100644\n',
      'unexpectedLine',
    ],
  ])('is an error, never a throw: %s', (_name, input, code) => {
    expect(errorOf(input)).toBe(code);
  });

  it('names the line of an error', () => {
    const result = parsePatch('@@ -1,2 +1,2 @@\n a\nb\n');
    expect(result).toMatchObject({ ok: false, error: { code: 'hunkCount', line: 3 } });
  });

  it('reads an empty line in a hunk as an empty context line, as git and jsdiff do', () => {
    const file = one('@@ -1,3 +1,3 @@\n a\n\n-b\n+c\n');
    expect(file.hunks[0]?.lines).toEqual([
      { kind: 'context', text: 'a' },
      { kind: 'context', text: '' },
      { kind: 'removed', text: 'b' },
      { kind: 'added', text: 'c' },
    ]);
    expect(value(sides(file))).toEqual({ before: 'a\n\nb\n', after: 'a\n\nc\n' });
  });

  it("reads old jsdiff's `-1,0` and `+1,0` starts of a first hunk as the start of the file", () => {
    const added = one('--- a\n+++ a\n@@ -1,0 +1,2 @@\n+a\n+b\n');
    expect(added.hunks[0]).toMatchObject({ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2 });
    expect(value(sides(added))).toEqual({ before: '', after: 'a\nb\n' });
    const emptied = one('--- a\n+++ a\n@@ -1,2 +1,0 @@\n-a\n-b\n');
    expect(emptied.hunks[0]).toMatchObject({ oldStart: 1, oldLines: 2, newStart: 0, newLines: 0 });
    expect(value(sides(emptied))).toEqual({ before: 'a\nb\n', after: '' });
    // Today's `-1,0 +2,2` (lines added after line 1) stays as it is.
    expect(one('@@ -1,0 +2,2 @@\n+a\n+b\n').hunks[0]).toMatchObject({ oldStart: 1, newStart: 2 });
    // Not after another hunk.
    expect(errorOf('@@ -1 +1 @@\n-a\n+b\n@@ -1,0 +1,2 @@\n+c\n+d\n')).toBe('hunkOrder');
  });

  it("ends git's binary data at the next file of any kind", () => {
    const both = files(
      'diff --git a/i.png b/i.png\nnew file mode 100644\nGIT binary patch\nliteral 5\nMcmZ?wbYNfr0RRCA\n\nliteral 0\nKcmV+b0RR6000031\n\n' +
        full(['-a', '+b'], 'next.txt'),
    );
    expect(both.map((file) => [file.newPath, file.binary, file.hunks.length])).toEqual([
      ['i.png', true, 0],
      ['next.txt', false, 1],
    ]);
  });

  it('is bounded: too long, too many lines, a hostile count', () => {
    expect(parsePatch('@@ -1 +1 @@\n-a\n+b\n', { maxLength: 10 })).toMatchObject({
      ok: false,
      error: { code: 'tooLarge' },
    });
    expect(parsePatch('\n'.repeat(11), { maxLines: 10 })).toMatchObject({
      ok: false,
      error: { code: 'tooLarge' },
    });
    const started = performance.now();
    expect(errorOf('x'.repeat(DEFAULT_MAX_LENGTH + 1))).toBe('tooLarge');
    // The defaults are ceilings: no option raises them.
    const huge = { maxLength: 2 ** 40, maxLines: 2 ** 40 };
    expect(parsePatch('x'.repeat(DEFAULT_MAX_LENGTH + 1), huge)).toMatchObject({
      ok: false,
      error: { code: 'tooLarge' },
    });
    expect(parsePatch('\n'.repeat(DEFAULT_MAX_LINES + 1), huge)).toMatchObject({
      ok: false,
      error: { code: 'tooLarge' },
    });
    expect(errorOf(`@@ -1,999999999 +1,999999999 @@\n${' a\n'.repeat(100_000)}`)).toBe('hunkCount');
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('never throws on random input, and what it reads applies back (2,000 cases)', () => {
    const next = random(226);
    const parts = [
      '@@ -1,2 +1,2 @@',
      '@@ -1 +1 @@',
      '@@ -0,0 +1 @@',
      '@@ -3,2 +3,1 @@ f()',
      '@@ -999999999 +1 @@',
      ' a',
      ' a\r',
      '-b',
      '+c',
      '+',
      '-',
      ' ',
      NO_NEWLINE,
      '--- a',
      '+++ b',
      '--- /dev/null',
      '+++ /dev/null',
      'diff --git a/x b/x',
      'Index: x',
      '====',
      '',
      'garbage',
      'Binary files a and b differ',
      'GIT binary patch',
      'new file mode 100644',
      'rename from x',
      '\uD800',
    ];
    for (let round = 0; round < 2000; round++) {
      const count = Math.floor(next() * 20);
      const lines = Array.from(
        { length: count },
        () => parts[Math.floor(next() * parts.length)] ?? '',
      );
      const input = lines.join(next() < 0.2 ? '\r\n' : '\n') + (next() < 0.5 ? '\n' : '');
      const result = parsePatch(input);
      if (!result.ok) {
        expect(typeof result.error.code).toBe('string');
        continue;
      }
      for (const file of result.value) {
        expect(compact(file.hunks).ok).toBe(true);
        const whole = wholeFile(file);
        const both = sides(file);
        expect(whole.ok).toBe(both.ok);
        if (both.ok) {
          expect(applied(reverseApply(both.value.after, file))).toBe(both.value.before);
        } else {
          expect(['notFullContext', 'binary']).toContain(both.error.code);
        }
        expect(['applied', 'conflict', 'error']).toContain(reverseApply('a\nb\n', file).status);
      }
    }
  });
});

describe('sides and wholeFile: both sides of a full-context patch (SPEC-CHG-01, -03)', () => {
  it('rebuilds before and after, for 0, 1 and n hunks', () => {
    expect(value(sides(one(header())))).toEqual({ before: '', after: '' });
    expect(value(sides(one(full([' a', '-b', '+c']))))).toEqual({
      before: 'a\nb\n',
      after: 'a\nc\n',
    });
    // A full-context patch split in two touching hunks.
    const split = one(`${header()}@@ -1,2 +1,2 @@\n a\n-b\n+B\n@@ -3,2 +3,3 @@\n c\n-d\n+D\n+E\n`);
    expect(value(sides(split))).toEqual({ before: 'a\nb\nc\nd\n', after: 'a\nB\nc\nD\nE\n' });
  });

  it('rebuilds an added and a deleted file', () => {
    expect(value(sides(one(full(['+a', '+b']))))).toEqual({ before: '', after: 'a\nb\n' });
    expect(value(sides(one(full(['-a', '-b', NO_NEWLINE]))))).toEqual({
      before: 'a\nb',
      after: '',
    });
  });

  it('refuses a compact patch, a gap and a binary patch', () => {
    const compactOne = one(`${header()}@@ -5,3 +5,3 @@\n a\n-b\n+c\n d\n`);
    expect(sides(compactOne)).toMatchObject({ ok: false, error: { code: 'notFullContext' } });
    expect(wholeFile(compactOne)).toMatchObject({ ok: false, error: { code: 'notFullContext' } });
    const gap = one(`${header()}@@ -1 +1 @@\n-a\n+b\n@@ -3 +3 @@\n-c\n+d\n`);
    expect(sides(gap)).toMatchObject({ ok: false, error: { code: 'notFullContext' } });
    const binary = one('Binary files a/x and b/x differ\n');
    expect(sides(binary)).toMatchObject({ ok: false, error: { code: 'binary' } });
    for (const bad of [undefined, null, 'x', {}, { hunks: 3 }]) {
      expect(sides(bad as unknown as FilePatch)).toMatchObject({
        ok: false,
        error: { code: 'invalidInput' },
      });
    }
  });

  it('needs proof that the hunks reach the end: a compact patch from line 1 is no whole file', () => {
    // Lines 1–5 of a longer file, with context: alone it looks like a whole file of 5 lines.
    const head = one('--- a\n+++ a\n@@ -1,5 +1,5 @@\n-l1\n+L1\n l2\n l3\n l4\n l5\n');
    for (const of of [sidesOf, wholeFileOf]) {
      expect(of(head, {})).toMatchObject({ ok: false, error: { code: 'notFullContext' } });
      expect(of(head, { newLines: 8 })).toMatchObject({
        ok: false,
        error: { code: 'notFullContext' },
      });
      expect(of(head, { oldLines: 4 })).toMatchObject({
        ok: false,
        error: { code: 'notFullContext' },
      });
      expect(of(head, { oldLines: 5 }).ok).toBe(true);
      expect(of(head, { newLines: 5 }).ok).toBe(true);
      expect(of(head, { fullContext: true }).ok).toBe(true);
    }
    // The patch proves it itself: a /dev/null side, or a no-newline marker that ends a side.
    expect(sidesOf(one('--- /dev/null\n+++ b\n@@ -0,0 +1 @@\n+a\n'), {}).ok).toBe(true);
    expect(sidesOf(one('--- a\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n'), {}).ok).toBe(true);
    expect(value(sidesOf(one(full(['-a', '+b', NO_NEWLINE])), {}))).toEqual({
      before: 'a\n',
      after: 'b',
    });
  });

  it('lays out the whole file: numbers, removed lines at their place, the marker', () => {
    const file = one(full([' a', '-b', '-c', '+B', ' d', '+e', NO_NEWLINE]));
    expect(value(wholeFile(file))).toEqual([
      { kind: 'context', text: 'a', oldLine: 1, newLine: 1 },
      { kind: 'removed', text: 'b', oldLine: 2 },
      { kind: 'removed', text: 'c', oldLine: 3 },
      { kind: 'added', text: 'B', newLine: 2 },
      { kind: 'context', text: 'd', oldLine: 4, newLine: 3 },
      { kind: 'added', text: 'e', newLine: 4, noNewline: true },
    ]);
    expect(value(wholeFile(one(header())))).toEqual([]);
  });
});

describe('compact: the compact diff (SPEC-CHG-03)', () => {
  const lines = numbered(400);
  const changeAt = (index: number) =>
    value(compact(one(full(replacing(lines, new Map([[index, 'changed']])))).hunks));

  // SPEC-CHG-03 AC-1
  it('AC-1: a 400-line file with one changed line shows 8 lines', () => {
    const hunks = changeAt(199);
    expect(hunks).toHaveLength(1);
    expect(hunks[0]).toMatchObject({ oldStart: 197, oldLines: 7, newStart: 197, newLines: 7 });
    expect(hunks[0]?.lines.map((line) => line.kind)).toEqual([
      'context',
      'context',
      'context',
      'removed',
      'added',
      'context',
      'context',
      'context',
    ]);
  });

  it.each([
    ['the first line', 0, 5, 1],
    ['the second line', 1, 6, 1],
    ['the third line', 2, 7, 1],
    ['the last line', 399, 5, 397],
    ['the line before the last', 398, 6, 396],
  ])('AC-1 at the edge of the file: %s', (_name, index, shown, start) => {
    const [hunk] = changeAt(index);
    expect(hunk?.lines).toHaveLength(shown);
    expect(hunk?.oldStart).toBe(start);
  });

  it('a 1-line file', () => {
    const hunks = value(compact(one(full(['-a', '+b'])).hunks));
    expect(hunks).toEqual([
      {
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        section: '',
        lines: [
          { kind: 'removed', text: 'a' },
          { kind: 'added', text: 'b' },
        ],
      },
    ]);
  });

  it('0 hunks, and a hunk without changes, give 0 hunks', () => {
    expect(value(compact([]))).toEqual([]);
    expect(value(compact(one(full([' a', ' b'])).hunks))).toEqual([]);
  });

  it('joins runs closer than twice the context, as diff -U3 does', () => {
    const close = new Map([
      [100, 'x'],
      [107, 'y'],
    ]); // 6 lines between them
    expect(value(compact(one(full(replacing(lines, close))).hunks))).toHaveLength(1);
    const apart = new Map([
      [100, 'x'],
      [108, 'y'],
    ]); // 7 lines between them
    const two = value(compact(one(full(replacing(lines, apart))).hunks));
    expect(two.map((hunk) => [hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines])).toEqual(
      [
        [98, 7, 98, 7],
        [106, 7, 106, 7],
      ],
    );
  });

  it('keeps the starts right when lines are added and removed before', () => {
    const body = [...numbered(10).map((line) => ` ${line}`)];
    body.splice(2, 0, '+new 1', '+new 2');
    body.push('-line 11', ' line 12');
    for (let i = 13; i <= 30; i++) body.push(` line ${i}`);
    body.push('-line 31', '+LINE 31');
    for (let i = 32; i <= 40; i++) body.push(` line ${i}`);
    const file = one(full(body));
    const hunks = value(compact(file.hunks));
    expect(
      hunks.map((hunk) => [hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines]),
    ).toEqual([
      [1, 5, 1, 7],
      [8, 7, 10, 6],
      [28, 7, 29, 7],
    ]);
    // What it cut parses again (the starts agree) and applies.
    const after = value(sides(file)).after;
    expect(applied(reverseApply(after, one(format(hunks))))).toBe(value(sides(file)).before);
  });

  it('takes another context, 0 included; refuses a bad one', () => {
    const hunks = value(compact(one(full(replacing(lines, new Map([[199, 'c']])))).hunks, 0));
    expect(hunks[0]).toMatchObject({ oldStart: 200, oldLines: 1, newStart: 200, newLines: 1 });
    const added = value(compact(one(full([' a', '+b', ' c'])).hunks, 0));
    expect(added[0]).toMatchObject({ oldStart: 1, oldLines: 0, newStart: 2, newLines: 1 });
    for (const context of [-1, 1.5, Number.NaN, 1e9]) {
      expect(compact([], context)).toMatchObject({ ok: false, error: { code: 'invalidInput' } });
    }
    expect(compact('x' as unknown as Hunk[])).toMatchObject({
      ok: false,
      error: { code: 'invalidInput' },
    });
  });

  it('keeps the marker of a change at the end of the file', () => {
    const body = replacing(numbered(10), new Map([[9, 'last']]));
    body.push(NO_NEWLINE);
    const [hunk] = value(compact(one(full(body)).hunks));
    expect(hunk?.lines.at(-1)).toEqual({ kind: 'added', text: 'last', noNewline: true });
  });
});

describe('reverseApply: Discard takes the change back out (SPEC-CHG-05)', () => {
  const before = numbered(100);
  const patch = one(full(replacing(before, new Map([[49, 'changed']]))));
  const after = value(sides(patch)).after;

  it('applies clean at the place', () => {
    expect(reverseApply(after, patch)).toEqual({
      status: 'applied',
      text: text(before),
      offsets: [0],
    });
  });

  it('applies with an offset when lines came or went above, and keeps those changes', () => {
    const moved = `${text(['n1', 'n2', 'n3', 'n4', 'n5'])}${after}`;
    expect(reverseApply(moved, patch)).toEqual({
      status: 'applied',
      text: `${text(['n1', 'n2', 'n3', 'n4', 'n5'])}${text(before)}`,
      offsets: [5],
    });
    const fewer = after.split('\n').slice(4).join('\n');
    const result = reverseApply(fewer, patch);
    expect(result).toMatchObject({ status: 'applied', offsets: [-4] });
    expect(applied(result)).toBe(text(before.slice(4)));
    // A change elsewhere, far from the hunk, stays.
    const elsewhere = after.replace('line 90\n', 'line ninety\n');
    expect(applied(reverseApply(elsewhere, patch))).toBe(
      text(before).replace('line 90\n', 'line ninety\n'),
    );
  });

  it('carries the offset of one hunk to the next, for n hunks', () => {
    const changed = new Map(Array.from({ length: 30 }, (_, i) => [i * 10 + 5, `new ${i}`]));
    const lines = numbered(300);
    const many = one(full(replacing(lines, changed)));
    const shifted = `inserted\n${value(sides(many)).after}`;
    const result = reverseApply(shifted, many);
    expect(result).toMatchObject({ status: 'applied' });
    if (result.status === 'applied') expect(result.offsets.every((d) => d === 1)).toBe(true);
    expect(applied(result)).toBe(`inserted\n${text(lines)}`);
  });

  it('is a conflict when the changed lines changed again', () => {
    const edited = after.replace('changed\n', 'changed by the user\n');
    expect(reverseApply(edited, patch)).toEqual({ status: 'conflict', hunk: 0, reason: 'noMatch' });
    // A context line changed: no fuzz.
    expect(reverseApply(after.replace('line 48\n', 'line 48!\n'), patch)).toMatchObject({
      status: 'conflict',
    });
    expect(reverseApply('', patch)).toMatchObject({ status: 'conflict', reason: 'noMatch' });
  });

  it('is a conflict when the lines stand twice at the same distance', () => {
    const old = [...numbered(10, 'z'), 'p', 'q', 'r', 'OLD', 's', 't', 'u', ...numbered(10, 'w')];
    const twice = one(full(replacing(old, new Map([[13, 'NEW']]))));
    const block = ['p', 'q', 'r', 'NEW', 's', 't', 'u'];
    const current = ['y0', 'y1', ...block, ...numbered(9, 'y'), ...block, 'y'];
    expect(reverseApply(text(current), twice)).toEqual({
      status: 'conflict',
      hunk: 0,
      reason: 'ambiguous',
    });
  });

  it('searches no further than maxOffset', () => {
    const far = `${text(numbered(20, 'pad'))}${after}`;
    expect(reverseApply(far, patch, { maxOffset: 19 })).toMatchObject({
      status: 'conflict',
      reason: 'noMatch',
    });
    expect(reverseApply(far, patch, { maxOffset: 20 })).toMatchObject({
      status: 'applied',
      offsets: [20],
    });
  });

  it('keeps line ends: CRLF, mixed, and a missing newline at the end', () => {
    const crlf = one(full([' a\r', '-b\r', '+B\r', ' c\r']));
    expect(applied(reverseApply('a\r\nB\r\nc\r\n', crlf))).toBe('a\r\nb\r\nc\r\n');
    // The same lines with LF are other lines.
    expect(reverseApply('a\nB\nc\n', crlf)).toMatchObject({ status: 'conflict' });

    const eof = one(full([' a', '-b', '+b', NO_NEWLINE]));
    expect(applied(reverseApply('a\nb', eof))).toBe('a\nb\n');
    // The user added the newline again: the last line is another line now.
    expect(reverseApply('a\nb\n', eof)).toMatchObject({ status: 'conflict' });
    const gained = one(full([' a', '-b', NO_NEWLINE, '+b']));
    expect(applied(reverseApply('a\nb\n', gained))).toBe('a\nb');
  });

  it('takes back an added file (empty) and a deleted one (empty file only)', () => {
    const added = one(full(['+a', '+b']));
    expect(applied(reverseApply('a\nb\n', added))).toBe('');
    const deleted = one(full(['-a', '-b']));
    expect(applied(reverseApply('', deleted))).toBe('a\nb\n');
    expect(reverseApply('new content\n', deleted)).toMatchObject({
      status: 'conflict',
      reason: 'noMatch',
    });
    const gitDeleted = one('--- a/d\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n');
    expect(applied(reverseApply('', gitDeleted))).toBe('a\n');
    expect(reverseApply('x\n', gitDeleted)).toMatchObject({ status: 'conflict' });
    // A hunk that only removed lines: with context it is found, without it has no place to go.
    const twenty = numbered(20);
    const removed = one(full(twenty.map((line) => (line === 'line 10' ? `-${line}` : ` ${line}`))));
    const without = text(twenty.filter((line) => line !== 'line 10'));
    expect(applied(reverseApply(without, removed))).toBe(text(twenty));
    expect(reverseApply(without, removed, { context: 0 })).toMatchObject({
      status: 'conflict',
      reason: 'noMatch',
    });
  });

  it('returns the file as it is for 0 hunks', () => {
    expect(reverseApply('x\n', one(header()))).toEqual({
      status: 'applied',
      text: 'x\n',
      offsets: [],
    });
  });

  it('pins a hunk whose old last line has no line break to the end of the file', () => {
    // Found at an offset, it would join "y" and "more" (review of #240, blocker 1).
    const eof = one(full([' x', '-y', NO_NEWLINE, '+y', '+z']));
    expect(reverseApply('top\nx\ny\nz\nmore\n', eof)).toMatchObject({
      status: 'conflict',
      reason: 'noMatch',
    });
    expect(applied(reverseApply('x\ny\nz\n', eof))).toBe('x\ny');
    // Pinned by the missing line break alone, without context.
    const body = [...numbered(10).map((line) => ` ${line}`), '-y', NO_NEWLINE, '+y', '+z'];
    const deep = one(full(body));
    expect(reverseApply(`${text(numbered(10))}y\nz\nmore\n`, deep, { context: 0 })).toMatchObject({
      status: 'conflict',
      reason: 'noMatch',
    });
    expect(applied(reverseApply(`${text(numbered(10))}y\nz\n`, deep, { context: 0 }))).toBe(
      `${text(numbered(10))}y`,
    );
  });

  it('pins a hunk at the start or without trailing context to the start or end of the file', () => {
    // The agent put X before the file; the user then changed the first "a": the same lines
    // further down must not be taken for it (review of #240, blocker 2).
    const before = ['a', 'b', 'c', 'd', 'e', 'f', 'X', 'a', 'b', 'c', 'g'];
    const prepended = one(full(['+X', ...before.map((line) => ` ${line}`)]));
    const edited = ['X', 'A', 'b', 'c', 'd', 'e', 'f', 'X', 'a', 'b', 'c', 'g'];
    expect(reverseApply(text(edited), prepended)).toMatchObject({
      status: 'conflict',
      reason: 'noMatch',
    });
    expect(applied(reverseApply(text(['X', ...before]), prepended))).toBe(text(before));

    // An added file the user wrote a line before or after.
    const added = one(full(['+p', '+q']));
    for (const current of ['user\np\nq\n', 'p\nq\nuser\n']) {
      expect(reverseApply(current, added)).toMatchObject({ status: 'conflict', reason: 'noMatch' });
    }

    // A change at the first or the last line, then a line added before or after it.
    const lines = numbered(20);
    const first = one(full(replacing(lines, new Map([[0, 'FIRST']]))));
    const last = one(full(replacing(lines, new Map([[19, 'LAST']]))));
    const firstAfter = value(sides(first)).after;
    const lastAfter = value(sides(last)).after;
    expect(reverseApply(`new\n${firstAfter}`, first)).toMatchObject({ status: 'conflict' });
    expect(reverseApply(`${lastAfter}new\n`, last)).toMatchObject({ status: 'conflict' });
    // Lines added at the other end do not matter.
    expect(applied(reverseApply(`${firstAfter}new\n`, first))).toBe(`${text(lines)}new\n`);
    expect(applied(reverseApply(`new\n${lastAfter}`, last))).toBe(`new\n${text(lines)}`);
  });

  it('is ambiguous when a copy of the lines stands nearer than the moved original', () => {
    // The file had the block "p q r NEW s t u" already; the agent made a second one out of
    // "… OLD …"; then 6 lines came above. The first copy is now nearer to the hunk's place.
    const block = (middle: string) => ['p', 'q', 'r', middle, 's', 't', 'u'];
    const old = [
      ...numbered(10, 'z'),
      ...block('NEW'),
      'w0',
      'w1',
      'w2',
      ...block('OLD'),
      ...numbered(4, 'end'),
    ];
    const twice = one(full(replacing(old, new Map([[23, 'NEW']]))));
    const after = value(sides(twice)).after;
    const current = `${text(numbered(6, 'ins'))}${after}`;
    expect(reverseApply(current, twice)).toEqual({
      status: 'conflict',
      hunk: 0,
      reason: 'ambiguous',
    });
    // At its place, the copy does not matter.
    expect(applied(reverseApply(after, twice))).toBe(text(old));
  });

  it('takes back random edits with far lines added, or is a conflict (300 cases)', () => {
    const next = random(240);
    const alphabet = ['a', 'b', 'c', 'd', '', ' x'];
    let appliedCount = 0;
    for (let round = 0; round < 300; round++) {
      const old = Array.from(
        { length: 5 + Math.floor(next() * 60) },
        () => alphabet[Math.floor(next() * alphabet.length)] ?? '',
      );
      const body: string[] = [];
      for (const line of old) {
        const roll = next();
        if (roll < 0.05) body.push(`+ins${round}`);
        if (roll < 0.85) body.push(` ${line}`);
        else if (roll < 0.92) body.push(`-${line}`);
        else body.push(`-${line}`, `+${line}!`);
      }
      const file = one(full(body));
      // Tagged lines go into gaps with no change within 4 lines either side.
      const changed = (index: number) => {
        const line = body[index];
        return line !== undefined && !line.startsWith(' ');
      };
      const gaps: number[] = [];
      for (let gap = 0; gap <= body.length; gap++) {
        let far = true;
        for (let j = gap - 4; j <= gap + 3; j++) if (changed(j)) far = false;
        if (far) gaps.push(gap);
      }
      const withTags = [...body];
      const picked = gaps.filter(() => next() < 0.1).reverse();
      for (const gap of picked) withTags.splice(gap, 0, ` TAG ${gap}`);
      const tagged = one(full(withTags));
      const expected = value(sides(tagged));
      const result = reverseApply(expected.after, file);
      if (result.status === 'applied') {
        expect(result.text).toBe(expected.before);
        appliedCount++;
      } else {
        expect(result.status).toBe('conflict');
      }
    }
    // Most apply: a conflict is the rare case of a copy within reach.
    expect(appliedCount).toBeGreaterThan(200);
  });

  it('is bounded: a hostile file stops at maxWork, never hangs', () => {
    // Away from the start and the end of the file, so the hunk is searched for.
    const pad = Array.from({ length: 10 }, () => ' q');
    const same = one(full([...pad, ' a', ' a', ' a', '-b', '+c', ' a', ' a', ' a', ...pad]));
    const flood = 'a\n'.repeat(50_000);
    let started = performance.now();
    expect(reverseApply(flood, same)).toMatchObject({ status: 'conflict', reason: 'noMatch' });
    expect(reverseApply(flood, same, { maxWork: 1000 })).toMatchObject({
      status: 'conflict',
      reason: 'searchLimit',
    });
    expect(performance.now() - started).toBeLessThan(5000);

    const mega = 'x'.repeat(1024 * 1024);
    const megaPatch = one(
      full([...pad, ` ${mega}`, ` ${mega}`, ` ${mega}`, '-b', '+c', ` ${mega}`]),
    );
    const megaFile = `${mega}\n`.repeat(30);
    started = performance.now();
    expect(reverseApply(megaFile, megaPatch).status).toBe('conflict');
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('is an error for what it cannot take', () => {
    expect(reverseApply(42 as unknown as string, patch)).toMatchObject({
      status: 'error',
      error: { code: 'invalidInput' },
    });
    expect(reverseApply('x', {} as FilePatch)).toMatchObject({
      status: 'error',
      error: { code: 'invalidInput' },
    });
    expect(reverseApply('x', one('Binary files a and b differ\n'))).toMatchObject({
      status: 'error',
      error: { code: 'binary' },
    });
    expect(reverseApply('a\n'.repeat(11), patch, { maxLines: 10 })).toMatchObject({
      status: 'error',
      error: { code: 'tooLarge' },
    });
    expect(reverseApply('x'.repeat(11), patch, { maxLength: 10 })).toMatchObject({
      status: 'error',
      error: { code: 'tooLarge' },
    });
    expect(reverseApply(after, patch, { context: -1 })).toMatchObject({
      status: 'error',
      error: { code: 'invalidInput' },
    });
  });

  it('takes back random edits exactly (500 cases), also from the compact patch', () => {
    const next = random(5);
    const alphabet = ['a', 'b', 'c', '', ' x', 'a\r'];
    for (let round = 0; round < 500; round++) {
      const old = Array.from(
        { length: Math.floor(next() * 40) },
        () => alphabet[Math.floor(next() * alphabet.length)] ?? '',
      );
      const body: string[] = [];
      for (const line of old) {
        const roll = next();
        if (roll < 0.1) body.push(`+ins${round}`);
        if (roll < 0.7) body.push(` ${line}`);
        else if (roll < 0.85) body.push(`-${line}`);
        else body.push(`-${line}`, `+${line}!`);
      }
      if (next() < 0.3) body.push(`+tail${round}`);
      if (body.length === 0) continue;
      const file = one(full(body));
      const both = value(sides(file));
      expect(both.before).toBe(text(old));
      expect(applied(reverseApply(both.after, file))).toBe(both.before);
      const cut = one(format(value(compact(file.hunks))));
      expect(applied(reverseApply(both.after, cut))).toBe(both.before);
    }
  });
});

describe('classify: text, binary, too large, deleted, renamed (FR-CHG-18)', () => {
  const change = (
    file: string,
    status: 'added' | 'deleted' | 'modified',
    patch: string,
    extra: { more?: boolean; sizeBytes?: number; additions?: number; deletions?: number } = {},
  ) => ({ file, status, patch, ...extra });

  const classes = (...input: Parameters<typeof classify>) => value(classify(...input));

  it('classifies 0, 1 and n changes, and refuses what is no list', () => {
    expect(classes([])).toEqual([]);
    const [modified] = classes([change('a.ts', 'modified', full([' a', '-b', '+c']))]);
    expect(modified).toMatchObject({
      file: 'a.ts',
      status: 'modified',
      content: 'text',
      truncated: false,
      textDiff: true,
    });
    expect(modified?.patch?.hunks).toHaveLength(1);
    const many = classes(
      Array.from({ length: 1000 }, (_, i) =>
        change(`f${i}.ts`, 'modified', full([`-${i}`, `+${i + 1}`])),
      ),
    );
    expect(many).toHaveLength(1000);
    expect(many.every((entry) => entry.content === 'text' && entry.textDiff)).toBe(true);
    expect(classify('x' as unknown as [])).toMatchObject({
      ok: false,
      error: { code: 'invalidInput' },
    });
  });

  it('a deleted file has no text diff; an added one has; `more` is truncated', () => {
    const [deleted, added, more] = classes([
      change('d.ts', 'deleted', full(['-a'])),
      change('n.ts', 'added', full(['+a', '+b'])),
      change('m.ts', 'modified', full(['-a', '+b']), { more: true }),
    ]);
    expect(deleted).toMatchObject({ content: 'text', textDiff: false });
    expect(added).toMatchObject({ content: 'text', textDiff: true });
    expect(more).toMatchObject({ truncated: true });
  });

  it('binary: a binary patch, or a NUL in the first 8 KB of a side', () => {
    const nulEarly = 'x'.repeat(BINARY_PROBE - 2) + '\0';
    const nulLate = 'x'.repeat(BINARY_PROBE) + '\0';
    const [marker, early, late, empty] = classes([
      change('i.png', 'added', 'Binary files /dev/null and b/i.png differ\n'),
      change('e.bin', 'modified', full([`-${nulEarly}`, '+a'])),
      change('l.bin', 'modified', full([`-${nulLate}`, '+a'])),
      change('z.txt', 'added', ''),
    ]);
    expect(marker).toMatchObject({ content: 'binary', textDiff: false });
    expect(early).toMatchObject({ content: 'binary', textDiff: false });
    expect(late).toMatchObject({ content: 'text' });
    expect(empty).toMatchObject({ content: 'unknown', textDiff: false, patch: { hunks: [] } });
  });

  it('too large: a side above maxTextSizeKB (UTF-8), the size on disk, the parse limits', () => {
    // 255 emoji and a line break: 1,021 bytes; 256: 1,025 bytes (a surrogate pair is 4).
    const fits = '😀'.repeat(255);
    const over = '😀'.repeat(256);
    const [small, large, disk] = classes(
      [
        change('a.txt', 'added', full([`+${fits}`])),
        change('b.txt', 'added', full([`+${over}`])),
        change('c.txt', 'modified', full(['-a', '+b']), { sizeBytes: 2048 }),
      ],
      { maxTextSizeKB: 1 },
    );
    expect(small).toMatchObject({ content: 'text' });
    expect(large).toMatchObject({ content: 'tooLarge', textDiff: false });
    expect(disk).toMatchObject({ content: 'tooLarge' });
    const [limits] = classes([change('d.txt', 'modified', full(['-a', `+${'b'.repeat(100)}`]))], {
      maxLength: 150,
    });
    expect(limits).toMatchObject({ content: 'tooLarge' });
  });

  it('clamps maxTextSizeKB to 1–10,240 (512 by default)', () => {
    const kb = (n: number) => change('x.txt', 'added', full([`+${'a'.repeat(n * 1024)}`]));
    expect(classes([kb(1)], { maxTextSizeKB: 0 })[0]?.content).toBe('tooLarge');
    expect(classes([kb(511)])[0]?.content).toBe('text');
    expect(classes([kb(512)])[0]?.content).toBe('tooLarge');
    expect(classes([kb(512)], { maxTextSizeKB: Number.NaN })[0]?.content).toBe('tooLarge');
    expect(classes([kb(600)], { maxTextSizeKB: 1e9 })[0]?.content).toBe('text');
  });

  it('malformed: a patch that does not parse, or holds more than one file', () => {
    const [bad, two] = classes([
      change('a.txt', 'modified', '@@ -1,3 +1,3 @@\n a\n'),
      change('b.txt', 'modified', `${full(['-a', '+b'], 'b.txt')}${full(['-c', '+d'], 'c.txt')}`),
    ]);
    expect(bad).toMatchObject({
      content: 'malformed',
      textDiff: false,
      error: { code: 'hunkCount' },
    });
    expect(two).toMatchObject({ content: 'malformed', error: { code: 'multipleFiles' } });
  });

  it('pairs renames: a deleted and an added file with the same content', () => {
    // As the diff route sends them (#225): git's patches with a /dev/null side, which proves that
    // the patch holds the whole file (#255).
    const content = ['export const x = 1;', 'export const y = 2;'];
    const gitDeleted = (name: string, lines: readonly string[]) =>
      `diff --git a/${name} b/${name}\ndeleted file mode 100644\n--- a/${name}\n+++ /dev/null\n` +
      `@@ -1,${lines.length} +0,0 @@\n${lines.map((line) => `-${line}\n`).join('')}`;
    const gitAdded = (name: string, lines: readonly string[]) =>
      `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n` +
      `@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}\n`).join('')}`;
    const [gone, other, came, second, empty1, empty2] = classes([
      change('old.ts', 'deleted', gitDeleted('old.ts', content)),
      change('keep.ts', 'deleted', gitDeleted('keep.ts', content)),
      change('new.ts', 'added', gitAdded('new.ts', content)),
      change('else.ts', 'added', gitAdded('else.ts', ['something else'])),
      change('e1.ts', 'deleted', 'diff --git a/e1.ts b/e1.ts\ndeleted file mode 100644\n'),
      change('e2.ts', 'added', 'diff --git a/e2.ts b/e2.ts\nnew file mode 100644\n'),
    ]);
    expect(gone).toMatchObject({ rename: { role: 'from', other: 'new.ts' }, textDiff: false });
    expect(came).toMatchObject({ rename: { role: 'to', other: 'old.ts' }, textDiff: false });
    expect(other?.rename).toBeUndefined();
    expect(second?.rename).toBeUndefined();
    expect(empty1?.rename).toBeUndefined();
    expect(empty2?.rename).toBeUndefined();

    const [git] = classes([
      change('b.ts', 'modified', 'diff --git a/a.ts b/b.ts\nrename from a.ts\nrename to b.ts\n'),
    ]);
    expect(git).toMatchObject({ rename: { role: 'to', other: 'a.ts' }, textDiff: false });
  });

  it('bounds the parse by maxTextSizeKB, and keeps no patch of a too large change', () => {
    expect(limitsForTextSize()).toEqual({ maxLength: 4 * 524_288 + 65_536, maxLines: 1_049_600 });
    expect(limitsForTextSize(1)).toEqual({ maxLength: 4 * 1024 + 65_536, maxLines: 3072 });
    expect(limitsForTextSize(10_240)).toEqual({
      maxLength: DEFAULT_MAX_LENGTH,
      maxLines: DEFAULT_MAX_LINES,
    });
    // Longer than the bound of 1 KB: too large without being parsed (not even malformed).
    const long = `@@ -1 +1 @@\n${'garbage\n'.repeat(10_000)}`;
    const [unparsed] = classes([change('a.txt', 'modified', long)], { maxTextSizeKB: 1 });
    expect(unparsed).toEqual({
      file: 'a.txt',
      status: 'modified',
      truncated: false,
      lossy: false,
      textDiff: false,
      content: 'tooLarge',
    });
    // Parsed, but a side is too large: the parsed patch is dropped.
    const [side] = classes([change('b.txt', 'added', full([`+${'b'.repeat(2048)}`]))], {
      maxTextSizeKB: 1,
    });
    expect(side).toMatchObject({ content: 'tooLarge' });
    expect(side?.patch).toBeUndefined();
  });

  it('pairs renames among 400 equal-length contents of 100 K in linear time', () => {
    const prefix = 'x'.repeat(100_000);
    const changes: ReturnType<typeof change>[] = [];
    for (let i = 0; i < 400; i++) {
      const tag = String(i).padStart(6, '0');
      // Every 40th added file is a rename of its deleted one; the rest differ in the last line.
      const added = i % 40 === 0 ? `D${tag}` : `A${tag}`;
      changes.push(
        change(
          `d${i}`,
          'deleted',
          `--- a/d\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-${prefix}\n-D${tag}\n`,
        ),
      );
      changes.push(
        change(
          `a${i}`,
          'added',
          `--- /dev/null\n+++ b/a\n@@ -0,0 +1,2 @@\n+${prefix}\n+${added}\n`,
        ),
      );
    }
    const started = performance.now();
    const result = classes(changes);
    expect(performance.now() - started).toBeLessThan(5000);
    const renamed = result.filter((entry) => entry.rename?.role === 'to');
    expect(renamed.map((entry) => [entry.file, entry.rename?.other])).toEqual(
      Array.from({ length: 10 }, (_, k) => [`a${k * 40}`, `d${k * 40}`]),
    );
  });

  it('never throws on entries of the wrong shape', () => {
    const result = classify([null, 3, { file: 1, status: 'x', patch: 2 }] as unknown as []);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.map((entry) => entry.content)).toEqual([
        'malformed',
        'malformed',
        'malformed',
      ]);
    }
  });
});

describe("OpenCode 2.4.1–2.4.3's patches as #225 probed them", () => {
  it('reads git headers with a quoted `"`, octal UTF-8, a tab after a blank, non-ASCII as is', () => {
    const quoted = one(
      'diff --git "a/say \\"hi\\".txt" "b/say \\"hi\\".txt"\nindex 1..2 100644\n' +
        '--- "a/say \\"hi\\".txt"\n+++ "b/say \\"hi\\".txt"\n@@ -1 +1 @@\n-a\n+b\n',
    );
    expect(quoted).toMatchObject({ oldPath: 'say "hi".txt', newPath: 'say "hi".txt' });
    const octal = one(
      'diff --git "a/Gr\\303\\274\\303\\237e.txt" "b/Gr\\303\\274\\303\\237e.txt"\n' +
        '--- "a/Gr\\303\\274\\303\\237e.txt"\n+++ "b/Gr\\303\\274\\303\\237e.txt"\n@@ -1 +1 @@\n-a\n+b\n',
    );
    expect(octal).toMatchObject({ oldPath: 'Grüße.txt', newPath: 'Grüße.txt' });
    const blank = one(
      'diff --git a/with space.txt b/with space.txt\n--- a/with space.txt\t\n+++ b/with space.txt\t\n@@ -1 +1 @@\n-a\n+b\n',
    );
    expect(blank).toMatchObject({ oldPath: 'with space.txt', newPath: 'with space.txt' });
    const unicode = one(
      'diff --git a/Grüße.txt b/Grüße.txt\n--- a/Grüße.txt\n+++ b/Grüße.txt\n@@ -1 +1 @@\n-a\n+b\n',
    );
    expect(unicode).toMatchObject({ oldPath: 'Grüße.txt', newPath: 'Grüße.txt' });
    // A header alone keeps the paths of `diff --git`, quoted or not.
    expect(one('diff --git "a/\\303\\274" "b/\\303\\274"\n')).toMatchObject({
      oldPath: 'ü',
      newPath: 'ü',
    });
    // A control character such as a tab makes no confined path (review 1 of #256).
    expect(one('diff --git "a/x\\ty" "b/x\\ty"\n')).toMatchObject({ unsafePath: true });
    // A quote that does not close is no quoted path, and no raw text either (#255).
    expect(errorOf('--- "a/x\n+++ "b/x\n')).toBe('badFileHeader');
  });

  const change = (patch: string, additions: number, deletions: number) => ({
    file: 'f',
    status: 'modified' as 'added' | 'deleted' | 'modified',
    patch,
    additions,
    deletions,
  });

  it('a header-only placeholder with counts (past the 10 MB cap) is truncated, not text', () => {
    const placeholders = [
      'diff --git a/big.txt b/big.txt\nindex 1..2 100644\n--- a/big.txt\n+++ b/big.txt\n',
      'diff --git a/big.txt b/big.txt\n',
    ];
    for (const patch of placeholders) {
      const [entry] = value(classify([change(patch, 120, 7)]));
      expect(entry).toMatchObject({ content: 'unknown', truncated: true, textDiff: false });
    }
  });

  it('an empty patch with 0/0 counts (a binary file) is unknown, not text', () => {
    for (const status of ['added', 'deleted', 'modified'] as const) {
      const [entry] = value(classify([{ ...change('', 0, 0), status }]));
      expect(entry).toMatchObject({ content: 'unknown', truncated: false, textDiff: false });
    }
    // With counts, an empty patch leaves lines out too.
    expect(value(classify([change('', 3, 0)]))[0]).toMatchObject({ truncated: true });
  });

  it('U+FFFD (bytes that are no UTF-8) is lossy: shown, never restored', () => {
    const patch = full([' a', '-caf\uFFFD', '+cafe', ' b']);
    const [entry] = value(classify([change(patch, 1, 1)]));
    expect(entry).toMatchObject({ content: 'text', lossy: true, textDiff: true });
    expect(reverseApply('a\ncafe\nb\n', one(patch))).toMatchObject({
      status: 'error',
      error: { code: 'lossy' },
    });
    // Only on the new side: what goes back is whole.
    const added = full([' a', '-cafe', '+caf\uFFFD', ' b']);
    expect(value(classify([change(added, 1, 1)]))[0]).toMatchObject({ lossy: true });
    expect(applied(reverseApply('a\ncaf\uFFFD\nb\n', one(added)))).toBe('a\ncafe\nb\n');
    expect(value(classify([change(full(['-a', '+b']), 1, 1)]))[0]).toMatchObject({
      lossy: false,
    });
  });

  it('a jsdiff patch of a tool call (P11) reads as the diff route does', () => {
    const tool = one(
      `Index: src/a.ts\n${'='.repeat(67)}\n--- src/a.ts\n+++ src/a.ts\n@@ -1,3 +1,3 @@\n x\n-y\n+z\n w\n`,
    );
    expect(tool).toMatchObject({ oldPath: 'src/a.ts', newPath: 'src/a.ts' });
    expect(value(compact(tool.hunks))).toHaveLength(1);
  });
});

describe('isBinary (FR-CHG-18)', () => {
  it('finds a NUL in the first 8 KB of a text or bytes, and none after', () => {
    expect(isBinary('')).toBe(false);
    expect(isBinary(`${'a'.repeat(BINARY_PROBE - 1)}\0`)).toBe(true);
    expect(isBinary(`${'a'.repeat(BINARY_PROBE)}\0`)).toBe(false);
    const bytes = new Uint8Array(BINARY_PROBE + 1).fill(65);
    expect(isBinary(bytes)).toBe(false);
    bytes[BINARY_PROBE - 1] = 0;
    expect(isBinary(bytes)).toBe(true);
    expect(isBinary(new Uint8Array(0))).toBe(false);
  });
});

describe('hardening before Discard writes files (#255)', () => {
  const NUL = '\0';

  describe('reverseApply pins a hunk with short trailing context to the end of the file', () => {
    it("the repros of #240's review: a conflict, never a line restored at the wrong place", () => {
      // before "b a b", after "b b"; the user added a "b": restoring "a" after the first "b" would
      // guess, so it is a conflict.
      const middle = one(full([' b', '-a', ' b']));
      expect(reverseApply('b\nb\nb\n', middle)).toMatchObject({
        status: 'conflict',
        reason: 'noMatch',
      });
      expect(applied(reverseApply('b\nb\n', middle))).toBe('b\na\nb\n');
      // before "", "a"; after "a"; the user added an "a".
      const blank = one(full(['-', ' a']));
      expect(reverseApply('a\na\n', blank)).toMatchObject({
        status: 'conflict',
        reason: 'noMatch',
      });
      expect(applied(reverseApply('a\n', blank))).toBe('\na\n');
    });

    it('1, 2 or 3 lines of trailing context: pinned below the context, searched from it on', () => {
      const lines = numbered(20);
      for (const fromEnd of [1, 2, 3]) {
        const at = lines.length - 1 - fromEnd;
        const patch = one(full(replacing(lines, new Map([[at, 'X']]))));
        const after = value(sides(patch)).after;
        expect(applied(reverseApply(after, patch))).toBe(text(lines));
        expect(applied(reverseApply(`top\n${after}`, patch))).toBe(`top\n${text(lines)}`);
        const appended = reverseApply(`${after}new\n`, patch);
        if (fromEnd < 3) expect(appended).toMatchObject({ status: 'conflict', reason: 'noMatch' });
        else expect(applied(appended)).toBe(`${text(lines)}new\n`);
      }
      // A context of 0 pins nothing by its context (git's -U0 has none).
      const zero = one(full(replacing(lines, new Map([[18, 'X']]))));
      const after = value(sides(zero)).after;
      expect(applied(reverseApply(`${after}new\n`, zero, { context: 0 }))).toBe(
        `${text(lines)}new\n`,
      );
    });
  });

  describe('header paths are confined to the repository', () => {
    it('isConfinedPath: relative, inside, no line break or NUL', () => {
      for (const path of ['a', 'a.txt', 'src/a.ts', 'say "hi".txt', 'Grüße.txt', '.a', 'a..b']) {
        expect(isConfinedPath(path), path).toBe(true);
      }
      for (const path of [
        '',
        '/etc/passwd',
        '//etc/passwd',
        '../etc/passwd',
        'a/../../etc/passwd',
        'a/..',
        '..',
        '.',
        './a',
        'a//b',
        'a/',
        'a\\..\\..\\b',
        '..\\b',
        '\\\\server\\share\\x',
        '\\x',
        'C:\\x',
        'c:x',
        `a${NUL}b`,
        'a\nb',
        'a\rb',
        // Review 1 of #256: a tab (a control character) and a name that ends in a dot.
        'x\ty',
        '...',
      ]) {
        expect(isConfinedPath(path), JSON.stringify(path)).toBe(false);
      }
      expect(isConfinedPath(42 as unknown as string)).toBe(false);
      // Very large: 1,000 segments, a name of 100,000 characters; one `..` deep inside is enough.
      const deep = Array.from({ length: 1000 }, (_, i) => `d${i}`);
      expect(isConfinedPath(deep.join('/'))).toBe(true);
      expect(isConfinedPath('n'.repeat(100_000))).toBe(true);
      expect(isConfinedPath([...deep.slice(0, 999), '..', 'x'].join('/'))).toBe(false);
    });

    it('drops a header path outside the repository and flags the patch', () => {
      const hunk = '@@ -1 +1 @@\n-a\n+b\n';
      const cases: [string, string][] = [
        ['quoted ..', '--- "a/../../etc/passwd"\n+++ "b/../../etc/passwd"\n'],
        [
          'git a//',
          'diff --git a//etc/passwd b//etc/passwd\n--- a//etc/passwd\n+++ b//etc/passwd\n',
        ],
        ['plain ..', '--- ../x\n+++ ../x\n'],
        ['absolute (a jsdiff patch of a tool call)', '--- /work/a.txt\n+++ /work/a.txt\n'],
        ['a NUL by octal', '--- "a/x\\000y"\n+++ "b/x\\000y"\n'],
        ['a newline by escape', '--- "a/x\\ny"\n+++ "b/x\\ny"\n'],
        ['a CR by escape', '--- "a/x\\ry"\n+++ "b/x\\ry"\n'],
        ['Windows', '--- C:\\x\n+++ ..\\..\\x\n'],
      ];
      for (const [name, head] of cases) {
        const file = one(`${head}${hunk}`);
        expect(file.oldPath, name).toBeUndefined();
        expect(file.newPath, name).toBeUndefined();
        expect(file.unsafePath, name).toBe(true);
        // Dropped is not /dev/null.
        expect(file, name).toMatchObject({ isNew: false, isDeleted: false });
        expect(value(sides(file))).toEqual({ before: 'a\n', after: 'b\n' });
      }
      // One side alone: the other stays.
      expect(one(`--- a.txt\n+++ /etc/passwd\n${hunk}`)).toMatchObject({
        oldPath: 'a.txt',
        unsafePath: true,
      });
      // `diff --git` alone, and its paths overruled by safe `---`/`+++` lines.
      expect(one('diff --git a/../x b/../x\n')).toMatchObject({ unsafePath: true });
      expect(one('diff --git a/../x b/../x\n').oldPath).toBeUndefined();
      expect(one(`diff --git a/../x b/../x\n--- a/x\n+++ b/x\n${hunk}`)).toMatchObject({
        oldPath: 'x',
        newPath: 'x',
        unsafePath: true,
      });
      // A safe patch has no flag.
      expect(one(`--- a.txt\n+++ a.txt\n${hunk}`).unsafePath).toBeUndefined();
    });

    it('drops a rename path outside the repository, raw or quoted', () => {
      for (const [from, to] of [
        ['/etc/passwd', 'b.ts'],
        ['../../etc/passwd', 'b.ts'],
        ['"a\\000b"', 'b.ts'],
        ['a.ts', '/tmp/x'],
        ['a.ts', '"..\\\\x"'],
      ] as const) {
        const file = one(`diff --git a/a.ts b/b.ts\nrename from ${from}\nrename to ${to}\n`);
        expect(file.unsafePath, `${from} ${to}`).toBe(true);
        const kept = [file.renameFrom, file.renameTo].filter((path) => path !== undefined);
        expect(kept.every((path) => isConfinedPath(path))).toBe(true);
        expect(kept).toHaveLength(1);
      }
    });

    it('classify hands out no unconfined path as rename.other', () => {
      const git = (from: string, to: string) =>
        `diff --git a/a.ts b/b.ts\nsimilarity index 100%\nrename from ${from}\nrename to ${to}\n`;
      const result = value(
        classify([
          { file: 'b.ts', status: 'added', patch: git('/etc/passwd', 'b.ts') },
          { file: 'c.ts', status: 'added', patch: git('../c.ts', 'c.ts') },
          { file: 'd.ts', status: 'deleted', patch: git('d.ts', '"\\n.ts"') },
          { file: 'e.ts', status: 'added', patch: git('a.ts', 'e.ts') },
        ]),
      );
      expect(result.map((entry) => entry.rename)).toEqual([
        undefined,
        undefined,
        undefined,
        { role: 'to', other: 'a.ts' },
      ]);
    });
  });

  describe('quoted paths', () => {
    it('a quoted "/dev/null" is /dev/null', () => {
      const added = one('--- "/dev/null"\n+++ "b/n.txt"\n@@ -0,0 +1 @@\n+a\n');
      expect(added).toMatchObject({ isNew: true, isDeleted: false, newPath: 'b/n.txt' });
      expect(added.oldPath).toBeUndefined();
      const deleted = one(
        'diff --git a/d.txt b/d.txt\n--- "a/d.txt"\n+++ "/dev/null"\n@@ -1 +0,0 @@\n-a\n',
      );
      expect(deleted).toMatchObject({ isNew: false, isDeleted: true, oldPath: 'd.txt' });
      expect(deleted.newPath).toBeUndefined();
    });

    it('an unterminated quote, an unknown escape or a bad octal byte is an error, never raw text', () => {
      const hunk = '@@ -1 +1 @@\n-a\n+b\n';
      for (const head of [
        '--- "a/x\n+++ "b/x\n',
        '--- a/x\n+++ "b/x\n',
        '--- "a/\\q"\n+++ b/x\n',
        '--- "a/x\\400"\n+++ b/x\n',
        '--- "a/x\\777"\n+++ b/x\n',
        '--- "a/x\\3"\n+++ b/x\n',
        '--- "a/\\303"\n+++ b/x\n',
        '--- "a/x" junk\n+++ b/x\n',
        'diff --git "a/x "b/x\n',
        'diff --git "a/x b/x\n',
        'diff --git "a/\\q" "b/x"\n',
        'diff --git "a/x" "b/x\n',
        'diff --git a/x b/x\nrename from "a/x\nrename to x\n',
        'diff --git a/x b/x\nrename from x\nrename to "x" y\n',
        'diff --git a/x b/x\nrename from "\\400"\nrename to x\n',
      ]) {
        expect(errorOf(`${head}${hunk}`), JSON.stringify(head)).toBe('badFileHeader');
      }
      // A tab after a quoted path (jsdiff's header) is no part of it.
      expect(one(`--- "a/x y"\t2026\n+++ "b/x y"\t2026\n${hunk}`)).toMatchObject({
        oldPath: 'a/x y',
      });
    });
  });

  describe('hard ceilings for maxOffset and maxWork', () => {
    const before = numbered(100);
    const patch = one(full(replacing(before, new Map([[49, 'changed']]))));
    const after = value(sides(patch)).after;

    it(`maxOffset: no option searches further than ${String(DEFAULT_MAX_OFFSET)} lines`, () => {
      const pad = (n: number) => text(numbered(n, 'pad'));
      for (const maxOffset of [DEFAULT_MAX_OFFSET + 1, 1e9, Number.MAX_SAFE_INTEGER]) {
        expect(
          reverseApply(`${pad(DEFAULT_MAX_OFFSET + 1)}${after}`, patch, { maxOffset }),
        ).toMatchObject({ status: 'conflict', reason: 'noMatch' });
        expect(
          reverseApply(`${pad(DEFAULT_MAX_OFFSET)}${after}`, patch, { maxOffset }),
        ).toMatchObject({ status: 'applied', offsets: [DEFAULT_MAX_OFFSET] });
      }
      // 0 and 1 still bind.
      expect(reverseApply(`${pad(1)}${after}`, patch, { maxOffset: 0 })).toMatchObject({
        status: 'conflict',
      });
      expect(reverseApply(`${pad(1)}${after}`, patch, { maxOffset: 1 })).toMatchObject({
        status: 'applied',
        offsets: [1],
      });
    });

    it(`maxWork: no option compares more than ${String(DEFAULT_MAX_WORK)} units`, () => {
      // Lines of 24,000 units: each place the hunk is tried costs three equal lines, about
      // 72,000 units; 1,000 places are above the ceiling, while the file stays under 32 Mi.
      const long = 'x'.repeat(24_000);
      const pad = Array.from({ length: 10 }, () => ' q');
      const hostile = one(
        full([...pad, ` ${long}`, ` ${long}`, ` ${long}`, '-b', '+c', ` ${long}`, ...pad]),
      );
      const flood = `${long}\n`.repeat(1100);
      expect(flood.length).toBeLessThan(DEFAULT_MAX_LENGTH);
      for (const maxWork of [DEFAULT_MAX_WORK, DEFAULT_MAX_WORK + 1, Number.MAX_SAFE_INTEGER]) {
        expect(reverseApply(flood, hostile, { maxWork })).toMatchObject({
          status: 'conflict',
          reason: 'searchLimit',
        });
      }
      expect(reverseApply(flood, hostile, { maxWork: 1 })).toMatchObject({
        reason: 'searchLimit',
      });
    });
  });

  describe('rename pairing takes its proof of a whole file from the patch', () => {
    const gitDeleted = (name: string, lines: readonly string[]) =>
      `diff --git a/${name} b/${name}\ndeleted file mode 100644\n--- a/${name}\n+++ /dev/null\n` +
      `@@ -1,${lines.length} +0,0 @@\n${lines.map((line) => `-${line}\n`).join('')}`;
    const gitAdded = (name: string, lines: readonly string[]) =>
      `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n` +
      `@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}\n`).join('')}`;

    it('an `added`/`deleted` status without a /dev/null side proves nothing', () => {
      // A compact patch of a longer file, sent as `deleted`: its first two lines only.
      const cut = '--- old.ts\n+++ old.ts\n@@ -1,2 +0,0 @@\n-a\n-b\n';
      const [gone, came] = value(
        classify([
          { file: 'old.ts', status: 'deleted', patch: cut },
          { file: 'new.ts', status: 'added', patch: gitAdded('new.ts', ['a', 'b']) },
        ]),
      );
      expect(gone?.rename).toBeUndefined();
      expect(came?.rename).toBeUndefined();
      const [gone2, came2] = value(
        classify([
          { file: 'old.ts', status: 'deleted', patch: gitDeleted('old.ts', ['a', 'b']) },
          {
            file: 'new.ts',
            status: 'added',
            patch: '--- new.ts\n+++ new.ts\n@@ -0,0 +1,2 @@\n+a\n+b\n',
          },
        ]),
      );
      expect(gone2?.rename).toBeUndefined();
      expect(came2?.rename).toBeUndefined();
    });

    it('0, 1 and n pairs with /dev/null sides', () => {
      expect(value(classify([]))).toEqual([]);
      const one1 = value(
        classify([
          { file: 'old.ts', status: 'deleted', patch: gitDeleted('old.ts', ['a', 'b']) },
          { file: 'new.ts', status: 'added', patch: gitAdded('new.ts', ['a', 'b']) },
        ]),
      );
      expect(one1.map((entry) => entry.rename)).toEqual([
        { role: 'from', other: 'new.ts' },
        { role: 'to', other: 'old.ts' },
      ]);
      const many = value(
        classify(
          Array.from({ length: 30 }, (_, i) => [
            { file: `d${i}`, status: 'deleted' as const, patch: gitDeleted(`d${i}`, [`c${i}`]) },
            { file: `a${i}`, status: 'added' as const, patch: gitAdded(`a${i}`, [`c${i}`]) },
          ]).flat(),
        ),
      );
      expect(many.filter((entry) => entry.rename?.role === 'to')).toHaveLength(30);
    });
  });

  describe('nits', () => {
    it('limitsForTextSize clamps ±Infinity to the bounds; NaN is the default', () => {
      expect(limitsForTextSize(Number.POSITIVE_INFINITY)).toEqual(limitsForTextSize(10_240));
      expect(limitsForTextSize(Number.NEGATIVE_INFINITY)).toEqual(limitsForTextSize(1));
      expect(limitsForTextSize(Number.NaN)).toEqual(limitsForTextSize());
    });

    it('a binary change over the size limit keeps no patch; a small one keeps it', () => {
      const nul = `${NUL}${'x'.repeat(4096)}`;
      const [big, disk, small] = value(
        classify(
          [
            { file: 'big.bin', status: 'modified', patch: full([`-${nul}`, '+a']) },
            {
              file: 'disk.bin',
              status: 'modified',
              patch: 'Binary files a/disk.bin and b/disk.bin differ\n',
              sizeBytes: 4096,
            },
            { file: 'small.bin', status: 'modified', patch: full([`-${NUL}`, '+a']) },
          ],
          { maxTextSizeKB: 1 },
        ),
      );
      expect(big).toMatchObject({ content: 'binary' });
      expect(big?.patch).toBeUndefined();
      expect(disk).toMatchObject({ content: 'binary' });
      expect(disk?.patch).toBeUndefined();
      expect(small).toMatchObject({ content: 'binary' });
      expect(small?.patch).toBeDefined();
    });

    it('reverseApply of an added file with 0 hunks needs an empty file', () => {
      const empty = one('diff --git a/n.txt b/n.txt\nnew file mode 100644\n');
      expect(empty.isNew).toBe(true);
      expect(applied(reverseApply('', empty))).toBe('');
      expect(reverseApply('the user wrote this\n', empty)).toMatchObject({
        status: 'conflict',
        hunk: 0,
        reason: 'noMatch',
      });
      // Not added: 0 hunks change nothing.
      expect(
        applied(reverseApply('x\n', one('diff --git a/m b/m\nold mode 100644\nnew mode 100755\n'))),
      ).toBe('x\n');
    });

    it('reverseApply never recreates a lossy deleted file', () => {
      const lossy = one('--- a/d\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-ok\n-bad \uFFFD\n');
      expect(reverseApply('', lossy)).toMatchObject({ status: 'error', error: { code: 'lossy' } });
    });
  });

  describe('review 1 of #256', () => {
    const hunk = '@@ -1 +1 @@\n-a\n+b\n';

    describe('isConfinedPath refuses names that are dangerous to write (minor 1, nit 4)', () => {
      it("no `.git` segment, as git's protectNTFS and protectHFS read it", () => {
        for (const path of [
          '.git',
          '.git/config',
          '.git/hooks/pre-commit',
          'sub/.git/config',
          'a\\.git\\config',
          '.GIT/config',
          '.Git',
          '.git.',
          '.git ',
          '.git. .',
          'git~1/config',
          'GIT~1',
          // HFS+ ignores these code points in a name.
          '.g\u200cit/config',
          '.gi\u200dt',
          '\ufeff.git/config',
          '.git\u206a',
        ]) {
          expect(isConfinedPath(path), JSON.stringify(path)).toBe(false);
        }
        for (const path of ['.gitignore', '.github/workflows/ci.yml', 'git', 'x.git', '.git2']) {
          expect(isConfinedPath(path), path).toBe(true);
        }
      });

      it('no `:`, no segment that ends in a dot or a blank, no Windows device name', () => {
        for (const path of [
          'a/b:c',
          'a/b::$DATA',
          '.git::$INDEX_ALLOCATION/config',
          'x/C:/y',
          'a:',
          'a/b.',
          'a/b ',
          'a/.. /x',
          'a/. /x',
          ' /etc/passwd',
          ' ',
          'a/.../b',
          'CON',
          'a/CON',
          'a/con',
          'a/nul.txt',
          'NUL.tar.gz',
          'aux',
          'PRN.x',
          'COM1',
          'com9.log',
          'LPT1',
          'lpt9.txt',
          'COM0',
          'lpt0.x',
          'COM\u00b9',
          'lpt\u00b3.c',
          'CONIN$',
          'conout$.x',
          'a/CON .txt',
        ]) {
          expect(isConfinedPath(path), JSON.stringify(path)).toBe(false);
        }
        for (const path of [
          'CONSOLE',
          'a/console.txt',
          'COM',
          'COM10',
          'LPT',
          'nul_x',
          'auxiliary.ts',
          'a.b',
          '.env',
          'a b/c d',
          ' a',
          'a\u00a0',
        ]) {
          expect(isConfinedPath(path), JSON.stringify(path)).toBe(true);
        }
      });

      it('no C0 or C1 control, DEL or bidi control; other Unicode is fine', () => {
        for (const path of [
          'a\tb',
          'a\x1b[2Jb',
          'a\x01',
          'a\x1f',
          'a\x7f',
          'a\x80',
          'a\x85b',
          'a\x9f',
          'a/\u202eexe.txt',
          'a\u200eb',
          'a\u200fb',
          'a\u202ab',
          'a\u202db',
          'a\u2066b',
          'a\u2069b',
          'a\u061cb',
        ]) {
          expect(isConfinedPath(path), JSON.stringify(path)).toBe(false);
        }
        for (const path of ['Grüße', '漢字.txt', 'a\u00a0b', '\u{1f468}\u200d\u{1f469}', 'é']) {
          expect(isConfinedPath(path), JSON.stringify(path)).toBe(true);
        }
      });

      it('0, 1, n and very large: one bad segment anywhere is enough', () => {
        expect(isConfinedPath('')).toBe(false);
        expect(isConfinedPath('a')).toBe(true);
        const deep = Array.from({ length: 1000 }, (_, i) => `d${i}`);
        expect(isConfinedPath(deep.join('/'))).toBe(true);
        for (const bad of ['.git', 'CON', 'x:', 'x.', '\u202e']) {
          expect(isConfinedPath([...deep.slice(0, 999), bad].join('/')), bad).toBe(false);
          expect(isConfinedPath([bad, ...deep].join('/')), bad).toBe(false);
        }
        expect(isConfinedPath(`${'n'.repeat(100_000)}.`)).toBe(false);
      });

      it('a parsed header and classify hand none of them out (probe P10)', () => {
        for (const path of ['.git/hooks/pre-commit', 'a/CON', 'a:b']) {
          const file = one(`--- ${path}\n+++ ${path}\n${hunk}`);
          expect(file.oldPath, path).toBeUndefined();
          expect(file.unsafePath, path).toBe(true);
        }
        const bidi = one(`--- "a/\\342\\200\\256evil"\n+++ "b/\\342\\200\\256evil"\n${hunk}`);
        expect(bidi).toMatchObject({ unsafePath: true });
        expect(bidi.oldPath).toBeUndefined();
        const result = value(
          classify([
            {
              file: 'b.ts',
              status: 'added',
              patch: 'diff --git a/a b/b.ts\nrename from .git/hooks/pre-commit\nrename to b.ts\n',
            },
            {
              file: 'c.ts',
              status: 'added',
              patch: 'diff --git a/a b/c.ts\nrename from "\\342\\200\\256evil"\nrename to c.ts\n',
            },
          ]),
        );
        expect(result.map((entry) => entry.rename)).toEqual([undefined, undefined]);
      });
    });

    describe('reverseApply takes an added file back only as a whole (minor 2)', () => {
      const added = one('--- /dev/null\n+++ b/n\n@@ -0,0 +1,2 @@\n+a\n+b\n');

      it('at any context, 0 included', () => {
        for (const context of [0, 1, 3, 100]) {
          expect(applied(reverseApply('a\nb\n', added, { context })), String(context)).toBe('');
          for (const current of ['user\na\nb\n', 'a\nb\nuser\n', 'a\nuser\nb\n', 'a\n', '']) {
            expect(
              reverseApply(current, added, { context }),
              `${String(context)} ${JSON.stringify(current)}`,
            ).toMatchObject({ status: 'conflict', hunk: 0, reason: 'noMatch' });
          }
        }
      });

      it('0, 1, n and very many lines', () => {
        for (const n of [1, 30, 10_000]) {
          const lines = numbered(n);
          const file = one(
            `--- /dev/null\n+++ b/n\n@@ -0,0 +1,${String(n)} @@\n${text(lines.map((line) => `+${line}`))}`,
          );
          expect(file.isNew).toBe(true);
          expect(applied(reverseApply(text(lines), file, { context: 0 }))).toBe('');
          expect(reverseApply(`${text(lines)}user\n`, file, { context: 0 })).toMatchObject({
            status: 'conflict',
          });
          expect(reverseApply(`user\n${text(lines)}`, file, { context: 0 })).toMatchObject({
            status: 'conflict',
          });
        }
        const empty = one('diff --git a/n b/n\nnew file mode 100644\n');
        expect(applied(reverseApply('', empty, { context: 0 }))).toBe('');
        expect(reverseApply('x\n', empty, { context: 0 })).toMatchObject({ status: 'conflict' });
      });
    });

    describe("reverseApply pins by the patch's own context (minor 3, GNU patch's pch_context)", () => {
      const lines = numbered(20);
      const after = text(lines.map((line, i) => (i === 9 ? 'X' : line)));

      it('a patch with less context than `context` applies to its unchanged file', () => {
        const u1 = one('--- a/f\n+++ b/f\n@@ -9,3 +9,3 @@\n line 9\n-line 10\n+X\n line 11\n');
        for (const context of [0, 1, 3, 5]) {
          expect(applied(reverseApply(after, u1, { context })), String(context)).toBe(text(lines));
        }
        expect(applied(reverseApply(`top\n${after}more\n`, u1))).toBe(`top\n${text(lines)}more\n`);
        const u3 =
          '--- a/f\n+++ b/f\n@@ -7,7 +7,7 @@\n line 7\n line 8\n line 9\n-line 10\n+X\n' +
          ' line 11\n line 12\n line 13\n';
        expect(applied(reverseApply(after, one(u3), { context: 5 }))).toBe(text(lines));
        // git's -U0: no context at all, so nothing is pinned by its context.
        const u0 = one('--- a/f\n+++ b/f\n@@ -10 +10 @@\n-line 10\n+X\n');
        expect(applied(reverseApply(after, u0))).toBe(text(lines));
        expect(applied(reverseApply(`top\n${after}`, u0))).toBe(`top\n${text(lines)}`);
      });

      it('a hunk with less trailing context than the patch has is still pinned to the end', () => {
        // -U1, the last line changed: 0 lines after it, where the patch has 1.
        const last = one('--- a/f\n+++ b/f\n@@ -19,2 +19,2 @@\n line 19\n-line 20\n+Y\n');
        const lastAfter = text([...lines.slice(0, 19), 'Y']);
        expect(applied(reverseApply(lastAfter, last))).toBe(text(lines));
        expect(reverseApply(`${lastAfter}more\n`, last)).toMatchObject({
          status: 'conflict',
          reason: 'noMatch',
        });
        // Two -U1 hunks: the first shows the context, the second is cut by the end of the file.
        const two = one(
          '--- a/f\n+++ b/f\n@@ -4,3 +4,3 @@\n line 4\n-line 5\n+V\n line 6\n' +
            '@@ -19,2 +19,2 @@\n line 19\n-line 20\n+Y\n',
        );
        const twoAfter = text(lines.map((line, i) => (i === 4 ? 'V' : i === 19 ? 'Y' : line)));
        expect(applied(reverseApply(twoAfter, two))).toBe(text(lines));
        expect(reverseApply(`${twoAfter}more\n`, two)).toMatchObject({ status: 'conflict' });
      });

      it('n and very many -U1 hunks apply where they stand, and after lines came above', () => {
        for (const count of [1, 30, 1000]) {
          const size = count * 4;
          const base = numbered(size);
          // Line 4k+3 (1-based) changed in each block of 4, a hunk of one line of context round it:
          // no hunk starts at line 1, so each shows the patch's context.
          const changed = base.map((line, i) => (i % 4 === 2 ? `${line}!` : line));
          const hunks: string[] = [];
          for (let k = 0; k < count; k++) {
            const at = 4 * k + 1;
            hunks.push(
              `@@ -${at + 1},3 +${at + 1},3 @@\n ${base[at] ?? ''}\n-${base[at + 1] ?? ''}\n` +
                `+${changed[at + 1] ?? ''}\n ${base[at + 2] ?? ''}\n`,
            );
          }
          const patch = one(`--- a/f\n+++ b/f\n${hunks.join('')}`);
          expect(applied(reverseApply(text(changed), patch)), String(count)).toBe(text(base));
          expect(applied(reverseApply(`top\n${text(changed)}`, patch)), String(count)).toBe(
            `top\n${text(base)}`,
          );
        }
      });
    });

    describe('a header path is at most MAX_PATH_LENGTH units (minor 4)', () => {
      it(`${String(MAX_PATH_LENGTH)} units`, () => {
        expect(MAX_PATH_LENGTH).toBe(4096);
      });

      it('quoted: 0, 1, 4,096 and 4,097 units', () => {
        const name = (n: number) => '\u6f22'.repeat(n);
        // 0: the empty path is no confined path.
        expect(one(`--- ""\n+++ ""\n${hunk}`)).toMatchObject({ unsafePath: true });
        for (const n of [1, MAX_PATH_LENGTH]) {
          expect(one(`--- "${name(n)}"\n+++ "${name(n)}"\n${hunk}`).oldPath).toBe(name(n));
        }
        expect(errorOf(`--- "${name(MAX_PATH_LENGTH + 1)}"\n+++ b/x\n${hunk}`)).toBe(
          'badFileHeader',
        );
        // As octal bytes, and in surrogate pairs.
        const octal = (n: number) => '\\346\\274\\242'.repeat(n);
        expect(one(`--- "${octal(MAX_PATH_LENGTH)}"\n+++ b/x\n${hunk}`).oldPath).toBe(
          name(MAX_PATH_LENGTH),
        );
        expect(errorOf(`--- "${octal(MAX_PATH_LENGTH + 1)}"\n+++ b/x\n${hunk}`)).toBe(
          'badFileHeader',
        );
        const pairs = (n: number) => '\u{1f600}'.repeat(n);
        expect(one(`--- "${pairs(MAX_PATH_LENGTH / 2)}"\n+++ b/x\n${hunk}`).oldPath).toBe(
          pairs(MAX_PATH_LENGTH / 2),
        );
        expect(errorOf(`--- "${pairs(MAX_PATH_LENGTH / 2 + 1)}"\n+++ b/x\n${hunk}`)).toBe(
          'badFileHeader',
        );
      });

      it('plain, in every header that names a path', () => {
        const ok = 'x'.repeat(MAX_PATH_LENGTH);
        const long = 'x'.repeat(MAX_PATH_LENGTH + 1);
        expect(one(`--- ${ok}\n+++ ${ok}\n${hunk}`).oldPath).toBe(ok);
        expect(one(`--- ${ok}\t2026\n+++ ${ok}\n${hunk}`).oldPath).toBe(ok);
        for (const head of [
          `--- ${long}\n+++ x\n`,
          `--- x\n+++ ${long}\n`,
          `--- "${long}"\n+++ x\n`,
          `diff --git a/${long} b/x\n`,
          `diff --git a/x b/${long}\n`,
          `diff --git "a/${long}" "b/x"\n`,
          `diff --git a/x b/x\nrename from ${long}\nrename to x\n`,
          `diff --git a/x b/x\nrename from x\nrename to "${long}"\n`,
        ]) {
          expect(errorOf(`${head}${hunk}`), head.slice(0, 20)).toBe('badFileHeader');
        }
      });

      it('8,000,000 units cost no time: the quote is read no further than the bound', () => {
        const huge = '\u6f22'.repeat(8_000_000);
        const started = performance.now();
        expect(errorOf(`--- "${huge}"\n+++ b/x\n${hunk}`)).toBe('badFileHeader');
        expect(errorOf(`--- ${huge}\n+++ b/x\n${hunk}`)).toBe('badFileHeader');
        expect(performance.now() - started).toBeLessThan(2000);
      });
    });

    describe('mode lines that contradict the headers (minor 5)', () => {
      it('`new file mode` needs `--- /dev/null`, `deleted file mode` needs `+++ /dev/null`', () => {
        for (const patch of [
          'diff --git a/m b/m\nnew file mode 100644\n--- a/m\n+++ b/m\n@@ -0,0 +1,2 @@\n+a\n+b\n',
          'diff --git a/o b/o\ndeleted file mode 100644\n--- a/o\n+++ b/o\n@@ -1,2 +0,0 @@\n-a\n-b\n',
          'diff --git a/m b/m\nnew file mode 100644\n--- "a/m"\n+++ b/m\n@@ -0,0 +1 @@\n+a\n',
          'diff --git a/o b/o\ndeleted file mode 100644\n--- a/o\n+++ "b/o"\n@@ -1 +0,0 @@\n-a\n',
          'diff --git a/m b/m\nnew file mode 100644\n--- a/../m\n+++ b/m\n@@ -0,0 +1 @@\n+a\n',
          'diff --git a/x b/x\nnew file mode 100644\ndeleted file mode 100644\n',
          'diff --git a/x b/x\ndeleted file mode 100644\nnew file mode 100644\n',
        ]) {
          expect(errorOf(patch), JSON.stringify(patch.split('\n')[1])).toBe('badFileHeader');
        }
        // The headers that agree still read.
        expect(
          one(
            'diff --git a/m b/m\nnew file mode 100644\n--- /dev/null\n+++ b/m\n@@ -0,0 +1 @@\n+a\n',
          ),
        ).toMatchObject({ isNew: true, newPath: 'm' });
        expect(
          one(
            'diff --git a/o b/o\ndeleted file mode 100644\n--- "a/o"\n+++ "/dev/null"\n@@ -1 +0,0 @@\n-a\n',
          ),
        ).toMatchObject({ isDeleted: true, oldPath: 'o' });
      });

      it('so a mode line alone pairs no rename and takes back no file (probes P8, P9)', () => {
        const del =
          'diff --git a/o b/o\ndeleted file mode 100644\n--- a/o\n+++ b/o\n@@ -1,2 +0,0 @@\n-a\n-b\n';
        const add =
          'diff --git a/n b/n\nnew file mode 100644\n--- /dev/null\n+++ b/n\n@@ -0,0 +1,2 @@\n+a\n+b\n';
        const [gone, came] = value(
          classify([
            { file: 'o', status: 'deleted', patch: del },
            { file: 'n', status: 'added', patch: add },
          ]),
        );
        expect(gone).toMatchObject({ content: 'malformed', error: { code: 'badFileHeader' } });
        expect(gone?.rename).toBeUndefined();
        expect(came?.rename).toBeUndefined();
      });
    });

    describe('missing tests (minor 6)', () => {
      it('overlong, surrogate and cut UTF-8 in a quoted path is badFileHeader', () => {
        for (const bytes of [
          '\\300\\256\\300\\256',
          '\\340\\200\\256',
          '\\355\\240\\200',
          '\\364\\220\\200\\200',
          '\\303',
          '\\377',
        ]) {
          expect(errorOf(`--- "a/${bytes}/x"\n+++ b/x\n${hunk}`), bytes).toBe('badFileHeader');
        }
      });

      it('a rename with both sides unsafe keeps neither and pairs nothing', () => {
        const patch = 'diff --git a/a b/b\nrename from ../a\nrename to /b\n';
        const file = one(patch);
        expect(file).toMatchObject({ unsafePath: true });
        expect(file.renameFrom).toBeUndefined();
        expect(file.renameTo).toBeUndefined();
        const result = value(
          classify([
            { file: 'a', status: 'deleted', patch },
            { file: 'b', status: 'added', patch },
          ]),
        );
        expect(result.map((entry) => entry.rename)).toEqual([undefined, undefined]);
      });
    });

    describe('nits', () => {
      it('a BOM at the start of a quoted path stays (nit 3)', () => {
        const file = one(`--- "\\357\\273\\277a/x"\n+++ "a/\\357\\273\\277x"\n${hunk}`);
        expect(file.oldPath).toBe('\ufeffa/x');
        expect(file.newPath).toBe('a/\ufeffx');
      });

      it('an octal byte of fewer than three digits, and text after the quote (nit 2)', () => {
        for (const head of [
          '--- "a/\\1"\n+++ b/x\n',
          '--- "a/\\12x"\n+++ b/x\n',
          '--- "a/x"y\n+++ b/x\n',
        ]) {
          expect(errorOf(`${head}${hunk}`), head).toBe('badFileHeader');
        }
      });
    });
  });
});
