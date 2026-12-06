// SPEC-CHAT-12: what is a candidate for a file link, and the place it names (chat/paths.ts).
import { describe, expect, it } from 'vitest';
import {
  codePath,
  findPaths,
  isPathLike,
  linkPath,
  MAX_PATH_LENGTH,
  parseLocation,
} from '../../src/chat/paths';

const candidates = (text: string) => findPaths(text).map((match) => match.candidate);

describe('file link candidates (SPEC-CHAT-12)', () => {
  it('reads the place: :line, :line:col, #Lline, #LlineCcol and a range', () => {
    expect(parseLocation('src/app.ts')).toEqual({ path: 'src/app.ts' });
    expect(parseLocation('src/app.ts:42')).toEqual({ path: 'src/app.ts', line: 42 });
    expect(parseLocation('src/app.ts:42:7')).toEqual({ path: 'src/app.ts', line: 42, column: 7 });
    expect(parseLocation('src/app.ts#L42')).toEqual({ path: 'src/app.ts', line: 42 });
    expect(parseLocation('src/app.ts#L42C3')).toEqual({ path: 'src/app.ts', line: 42, column: 3 });
    expect(parseLocation('src/app.ts#L10-L20')).toEqual({ path: 'src/app.ts', line: 10 });
    // Line 0 is the first line; a number of 10 digits is no line.
    expect(parseLocation('a.ts:0:0')).toEqual({ path: 'a.ts', line: 1, column: 1 });
    expect(parseLocation('a.ts:1234567890')).toBeUndefined();
    // A drive letter is no line.
    expect(parseLocation('C:\\work\\a.ts:3')).toEqual({ path: 'C:\\work\\a.ts', line: 3 });
  });

  it('takes paths with a slash or an extension, nothing else', () => {
    for (const path of [
      'src/app.ts',
      './a',
      '../b/c',
      '/abs/file',
      'README.md',
      '.env',
      'types.d.ts',
      'C:\\Users\\me\\a.ts',
      'C:/Users/me/a.ts',
      'docs/Übersicht.md',
      'src/数据.ts',
      '~/.ssh/id_rsa',
      '../../etc/passwd',
    ]) {
      expect(isPathLike(path), path).toBe(true);
    }
    for (const path of [
      '',
      'word',
      '3.5',
      '...',
      '//',
      'https://opencode.ai/a.ts',
      'file:///etc/passwd',
      'command:opencode.auth.login',
      'javascript:alert(1)',
      'a\u0000.ts',
      'a\n.ts',
      'x'.repeat(MAX_PATH_LENGTH - 3) + '.ts' + 'x',
    ]) {
      expect(isPathLike(path), JSON.stringify(path.slice(0, 40))).toBe(false);
    }
    expect(isPathLike(`${'d/'.repeat((MAX_PATH_LENGTH - 4) / 2)}a.ts`)).toBe(true);
  });

  it('finds 0, 1 and many candidates in running text, with their places, sentence punctuation cut', () => {
    expect(findPaths('')).toEqual([]);
    expect(findPaths('No paths here, version 1.2.3.')).toEqual([]);
    expect(findPaths('See src/app.ts:42.')).toEqual([
      { start: 4, end: 17, candidate: 'src/app.ts:42' },
    ]);
    expect(
      candidates(
        'Edit (src/a.ts), "b.md", c/d.json; e.ts! and https://x.org/f.ts or ~/.ssh/id_rsa',
      ),
    ).toEqual(['src/a.ts', 'b.md', 'c/d.json', 'e.ts', '~/.ssh/id_rsa']);
    const many = Array.from({ length: 5000 }, (_, index) => `f${String(index)}.ts`).join(' ');
    expect(findPaths(many)).toHaveLength(5000);
  });

  it('keeps Unicode and Windows paths; white space ends a candidate in running text', () => {
    expect(candidates('Öffnen Sie docs/Übersicht.md und C:\\work\\a b.ts')).toEqual([
      'docs/Übersicht.md',
      'C:\\work\\a',
      'b.ts',
    ]);
  });

  it('skips a very long run without a space at once: a line of 1,000,000 characters', () => {
    const line = 'x'.repeat(1_000_000);
    const started = performance.now();
    expect(findPaths(line)).toEqual([]);
    expect(findPaths(`${line} a.ts`)).toEqual([
      { start: 1_000_001, end: 1_000_005, candidate: 'a.ts' },
    ]);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('point 2: takes linear time on words that made the old patterns backtrack (250 words of 4,000 characters)', () => {
    const shapes = [
      '.,'.repeat(2000) + 'x',
      '.' + 'a'.repeat(4000) + '=',
      '.:'.repeat(2000) + 'x',
      '!?'.repeat(2000) + '.',
    ];
    for (const shape of shapes) {
      const words = Array.from({ length: 250 }, () => shape);
      const started = performance.now();
      expect(findPaths(words.join(' '))).toEqual([]);
      for (const word of words) {
        expect(isPathLike(word)).toBe(false);
        expect(parseLocation(word)).toBeUndefined();
      }
      // Linear: a few milliseconds; the old patterns took seconds. Generous, so it is never flaky.
      expect(performance.now() - started, shape.slice(0, 8)).toBeLessThan(2000);
    }
  });

  it('stops after a limit of candidates', () => {
    const text = Array.from({ length: 5000 }, (_, index) => `f${String(index)}.ts`).join(' ');
    expect(findPaths(text, 0)).toEqual([]);
    expect(findPaths(text, 1).map((match) => match.candidate)).toEqual(['f0.ts']);
    expect(findPaths(text, 500)).toHaveLength(500);
  });

  it('takes all of an inline code span, spaces too, but no line break or URL', () => {
    expect(codePath('src/my file.ts:3')).toBe('src/my file.ts:3');
    expect(codePath(' src/a.ts ')).toBe('src/a.ts');
    expect(codePath('npm test')).toBeUndefined();
    expect(codePath('a.ts\nb.ts')).toBeUndefined();
    expect(codePath('https://opencode.ai/a.ts')).toBeUndefined();
  });

  it('takes the target of a Markdown link to a path, decoded, never a URL', () => {
    expect(linkPath('src/a.ts#L3')).toBe('src/a.ts#L3');
    expect(linkPath('my%20file.ts')).toBe('my file.ts');
    expect(linkPath('%C3%9Cbersicht.md')).toBe('Übersicht.md');
    expect(linkPath('C:/work/a.ts')).toBe('C:/work/a.ts');
    expect(linkPath('%E0%A4%A.ts')).toBe('%E0%A4%A.ts');
    for (const href of [
      '',
      '#section',
      'https://opencode.ai/a.ts',
      'file:///etc/passwd',
      'command:x.ts',
      '//server/share/a.ts',
      'mailto:a@b.ts',
    ]) {
      expect(linkPath(href), href).toBeUndefined();
    }
  });
});
