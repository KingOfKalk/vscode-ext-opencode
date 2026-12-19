// SPEC-CHAT-09, FR-CTX-02, FR-SUB-06 (#169, #220): the @-mentions on the host, with a fake host.
// What the popup offers for 0, 1, 50 and very many matches, a workspace of 200,000 files (the
// index's cap, then OpenCode's finder), queries of 256 characters and more, ignored, hidden and
// excluded files, `.git`, a hidden folder of 50,000 files, a path behind a link out of the
// workspace, 30 subagents, and the newest query only.
import { describe, expect, it, vi } from 'vitest';
import type { IgnoreStatus } from '../../src/chat/files';
import {
  braceAlternatives,
  fuzzyScore,
  globMatcher,
  INDEX_LIST_TIMEOUT_MS,
  isHiddenPath,
  MAX_CREATED_WHILE_LISTING,
  MAX_EXCLUDE_FOLDERS,
  MAX_EXCLUDE_GLOB_TEXT,
  MAX_EXCLUDE_GLOBS,
  MAX_EXCLUDE_KEPT,
  MAX_EXCLUDE_LIVE,
  MAX_EXCLUDE_PATTERN_LENGTH,
  MAX_EXCLUDE_PATTERNS,
  MAX_EXCLUDE_STEP_WORK,
  MAX_EXCLUDE_WORK,
  MAX_GLOB_ALTERNATIVES,
  MAX_HIDDEN_FOLDER_ENTRIES,
  MAX_HIDDEN_ROUNDS,
  MAX_INDEX_FILES,
  MAX_KEPT_ANSWERS,
  MAX_LISTED_ENTRIES_PER_ANSWER,
  MAX_MENTION_CANDIDATES,
  MENTION_SEARCH_TIMEOUT_MS,
  type MentionAgent,
  type MentionHost,
  MentionIndex,
  MentionSession,
  type MentionTarget,
  MIN_CONFINE_SLICE,
  MIN_GROUP_RESULTS,
  NOT_IGNORED_ANSWER_TTL_MS,
  pathKey,
  rank,
  viewMention,
} from '../../src/chat/mentions';
import { MAX_MENTION_QUERY_LENGTH, MAX_MENTION_RESULTS } from '../../src/chat/protocol';

const ROOT = '/w';
const at = (relative: string) => `${ROOT}/${relative}`;

interface FakeOptions {
  files?: string[];
  agents?: MentionAgent[];
  excluded?: (relative: string) => boolean;
  /**
   * Ignored paths; 'fails': the host throws; 'unknown': a repository, but Git gives no answer;
   * 'missing': the answer leaves the paths out; 'no-repository': no Git, or no repository; a
   * function: the answer per path.
   */
  ignored?:
    | Set<string>
    | 'fails'
    | 'unknown'
    | 'missing'
    | 'no-repository'
    | ((path: string) => IgnoreStatus);
  /** Paths the resolver refuses (a link out of the workspace). */
  outside?: Set<string>;
  /** Links in the workspace: a relative path and the relative target the resolver walks to. */
  links?: Record<string, string>;
  /** The finder's answer: relative paths (folders end with `/`); undefined: not connected. */
  find?: (query: string, limit: number) => { path: string; kind: 'file' | 'folder' }[] | undefined;
  folders?: { name: string; path: string }[];
  /** The listing of `findFiles`, instead of `files` (one that hangs). */
  list?: () => Promise<string[]>;
  /** The listing of the hidden files, instead of the hidden ones of `files` (one that hangs). */
  listHidden?: (max: number) => Promise<string[]>;
  /**
   * The names of a folder's entries (#242), instead of those `files` gives it (the first segment
   * of each file below it); undefined: it cannot be read.
   */
  entries?: (folder: string) => string[] | undefined;
}

/** Whether a relative path of the fake is hidden: what the host's two listings split by. */
const hiddenName = (relative: string) => relative.split('/').some((part) => part.startsWith('.'));

function fakeHost(options: FakeOptions = {}) {
  const ignoredAsked: string[][] = [];
  const found: { query: string; limit: number }[] = [];
  const checked: string[] = [];
  const listed: number[] = [];
  const listedHidden: number[] = [];
  const listedFolders: string[] = [];
  const host: MentionHost = {
    folders: () => options.folders ?? [{ name: 'w', path: ROOT }],
    list: (max) => {
      listed.push(max);
      if (options.list) return options.list();
      const visible = (options.files ?? []).filter((each) => !hiddenName(each));
      return Promise.resolve(visible.slice(0, max).map(at));
    },
    // As findFiles of the hidden files, but with `.git` too: the index refuses it itself.
    listHidden: (max) => {
      listedHidden.push(max);
      if (options.listHidden) return options.listHidden(max);
      const hidden = (options.files ?? []).filter(hiddenName);
      return Promise.resolve(hidden.slice(0, max).map(at));
    },
    excluded: (relative) => options.excluded?.(relative) ?? false,
    ignored: (paths) => {
      ignoredAsked.push([...paths]);
      const value = options.ignored;
      if (value === 'fails') return Promise.reject(new Error('no git'));
      if (value === 'missing') return Promise.resolve(new Map<string, IgnoreStatus>());
      if (value === 'unknown' || value === 'no-repository') {
        return Promise.resolve(new Map(paths.map((path): [string, IgnoreStatus] => [path, value])));
      }
      if (typeof value === 'function') {
        return Promise.resolve(
          new Map(paths.map((path): [string, IgnoreStatus] => [path, value(path)])),
        );
      }
      const ignored = value ?? new Set<string>();
      return Promise.resolve(
        new Map(
          paths.map((path): [string, IgnoreStatus] => [
            path,
            ignored.has(path) ? 'ignored' : 'not-ignored',
          ]),
        ),
      );
    },
    checker: () => (path) => {
      checked.push(path);
      if (options.outside?.has(path) === true) return Promise.resolve(undefined);
      const relative = path.slice(ROOT.length + 1);
      const targetRelative = options.links?.[relative] ?? relative;
      return Promise.resolve({
        path,
        relative,
        target: at(targetRelative),
        targetRelative,
      });
    },
    entries: (folder, max) => {
      listedFolders.push(folder);
      if (options.entries) return Promise.resolve(options.entries(folder)?.slice(0, max + 1));
      const below = `${folder}/`;
      const names = new Set<string>();
      for (const each of (options.files ?? []).map(at)) {
        if (each.startsWith(below)) names.add(each.slice(below.length).split('/')[0] as string);
      }
      return Promise.resolve([...names].slice(0, max + 1));
    },
    find: (query, limit) => {
      found.push({ query, limit });
      return Promise.resolve(options.find?.(query, limit));
    },
    subagents: () => options.agents ?? [],
  };
  return { host, ignoredAsked, found, checked, listed, listedHidden, listedFolders };
}

const search = (index: MentionIndex, query: string) =>
  index.search(query, new AbortController().signal);

const labels = (targets: readonly MentionTarget[]) =>
  targets.map((target) => (target.kind === 'agent' ? `@${target.name}` : target.label));

const files = (count: number, name = (index: number) => `src/file${String(index)}.ts`) =>
  Array.from({ length: count }, (_, index) => name(index));

describe('fuzzy matching (SPEC-CHAT-09)', () => {
  it('matches the characters in order, in any case; nothing else', () => {
    expect(fuzzyScore('sat', 'src/app.ts')).toBeDefined();
    expect(fuzzyScore('SRC', 'src/app.ts')).toBeDefined();
    expect(fuzzyScore('tas', 'src/app.ts')).toBeUndefined();
    expect(fuzzyScore('x', 'src/app.ts')).toBeUndefined();
  });

  it('ranks the name itself, then a name that starts with it, then one piece, then spread out', () => {
    const paths = ['src/Zapp.ts', 'src/application.ts', 'src/app.ts', 'lib/a-p-p.ts', 'apps/x.ts'];
    const byName = rank(paths, (path) => path, 'app.ts', 10);
    expect(byName[0]).toBe('src/app.ts');
    // In one piece before spread out.
    expect(byName.indexOf('src/Zapp.ts')).toBeLessThan(byName.indexOf('lib/a-p-p.ts'));
    // A name that starts with it, the shorter first, before the text inside a name.
    expect(rank(paths, (path) => path, 'app', 10)).toEqual([
      'src/app.ts',
      'src/application.ts',
      'apps/x.ts',
      'src/Zapp.ts',
      'lib/a-p-p.ts',
    ]);
  });

  it('an empty query lists everything, the shallow paths first', () => {
    expect(rank(['a/b/c.ts', 'z.ts', 'a/', 'a/b.ts'], (path) => path, '', 10)).toEqual([
      'a/',
      'z.ts',
      'a/b.ts',
      'a/b/c.ts',
    ]);
  });

  it('keeps the best `max` of 50,000 paths in one pass', () => {
    const many = files(50_000);
    const best = rank(many, (path) => path, 'file4999', 5);
    expect(best[0]).toBe('src/file4999.ts');
    expect(best).toHaveLength(5);
    expect(rank(many, (path) => path, 'nothing-like-it', 5)).toEqual([]);
  });

  it('for the same score a visible path comes before a hidden one (#220)', () => {
    const hidden = (path: string) => path.startsWith('.');
    expect(rank(['.b', 'zz'], (path) => path, '', 10)).toEqual(['.b', 'zz']);
    expect(rank(['.b', 'zz'], (path) => path, '', 10, hidden)).toEqual(['zz', '.b']);
    // A better score still wins: the hidden exact name before a visible spread-out match.
    expect(rank(['src/x-y-z.ts', '.xyz'], (path) => path, 'xyz', 10, hidden)).toEqual([
      '.xyz',
      'src/x-y-z.ts',
    ]);
  });

  it('a query of 256 characters is matched, also against a path that long', () => {
    const query = 'a'.repeat(MAX_MENTION_QUERY_LENGTH);
    expect(fuzzyScore(query, `${query}.ts`)).toBeDefined();
    expect(fuzzyScore(query, 'a.ts')).toBeUndefined();
  });
});

describe('hidden and excluded paths', () => {
  it('a segment that starts with a dot is hidden', () => {
    expect(isHiddenPath('.env')).toBe(true);
    expect(isHiddenPath('a/.cache/b.ts')).toBe(true);
    expect(isHiddenPath('.github/workflows/ci.yml')).toBe(true);
    expect(isHiddenPath('src/a.ts')).toBe(false);
    expect(isHiddenPath('src/a.d.ts')).toBe(false);
  });

  it('reads the globs of files.exclude: a match hides everything below it', () => {
    const excluded = globMatcher([
      '**/node_modules',
      'build',
      '**/*.log',
      '{out,dist}',
      'tmp[0-9]',
    ]);
    expect(excluded('node_modules/a/index.js')).toBe(true);
    expect(excluded('pkg/node_modules/a.js')).toBe(true);
    expect(excluded('build/a.js')).toBe(true);
    expect(excluded('src/build/a.js')).toBe(false);
    expect(excluded('logs/x.log')).toBe(true);
    expect(excluded('dist/a.js')).toBe(true);
    expect(excluded('tmp1/a')).toBe(true);
    expect(excluded('tmpx/a')).toBe(false);
    expect(excluded('src/a.ts')).toBe(false);
  });

  it('a pattern it cannot read hides nothing; no patterns hide nothing', () => {
    expect(globMatcher(['{a,b'])('a/x')).toBe(false);
    expect(globMatcher([])('anything')).toBe(false);
  });

  it('reads ?, classes, ranges and a negated class, one segment each', () => {
    const excluded = globMatcher(['a?c', 'log[!0-9]', '**/x[a-c]y/**', 'deep/**/z.ts']);
    expect(excluded('abc/f')).toBe(true);
    expect(excluded('ac')).toBe(false);
    expect(excluded('a/c')).toBe(false);
    expect(excluded('logx')).toBe(true);
    expect(excluded('log1')).toBe(false);
    expect(excluded('p/q/xby/r')).toBe(true);
    expect(excluded('p/q/xdy/r')).toBe(false);
    expect(excluded('deep/z.ts')).toBe(true);
    expect(excluded('deep/a/b/c/z.ts')).toBe(true);
    expect(excluded('deeper/z.ts')).toBe(false);
  });

  it('braces, commas and a slash in a class are characters of it, as in VS Code', () => {
    expect(braceAlternatives('[{,}]x')).toEqual(['[{,}]x']);
    expect(braceAlternatives('{a,[b,c]}y')?.sort()).toEqual(['[b,c]y', 'ay']);
    const excluded = globMatcher(['[{,}]x', '{a,[b,c]}y', '[q/r]z']);
    for (const path of ['{x', ',x', '}x/f', 'ay', 'by', ',y', 'cy', 'qz', 'rz']) {
      expect(excluded(path)).toBe(true);
    }
    for (const path of ['ax', '[x', 'dy', '/z', 'q/rz', 'z']) expect(excluded(path)).toBe(false);
    // A `]` first in a class is a character of it; `[]` without another `]` is no class.
    const bracket = globMatcher(['[]x]y', '[!]]z', '[]w']);
    for (const path of [']y', 'xy', 'az', '[]w']) expect(bracket(path)).toBe(true);
    for (const path of ['ay', ']z', 'w', ']w']) expect(bracket(path)).toBe(false);
  });

  it('1 pattern, and n patterns: any of them hides', () => {
    expect(globMatcher(['*.log'])('a.log')).toBe(true);
    expect(globMatcher(['*.log'])('a.txt')).toBe(false);
    const many = globMatcher(Array.from({ length: 30 }, (_, index) => `dir${String(index)}`));
    expect(many('dir29/a')).toBe(true);
    expect(many('dir30/a')).toBe(false);
  });

  describe('patterns from a cloned repository: bounded work (ReDoS)', () => {
    const quickly = (work: () => void, ms: number) => {
      const started = performance.now();
      work();
      return performance.now() - started < ms;
    };

    it('*a*a*a…*c against a long name of a: no backtracking blow-up', () => {
      const pattern = `${'*a'.repeat(12)}*c`;
      const excluded = globMatcher([pattern, `**/${pattern}`, `${'*a'.repeat(100)}*c`]);
      for (const length of [60, 255, 4096]) {
        const name = 'a'.repeat(length);
        expect(quickly(() => expect(excluded(name)).toBe(false), 1000)).toBe(true);
        expect(quickly(() => expect(excluded(`x/y/${name}`)).toBe(false), 1000)).toBe(true);
      }
      expect(excluded(`${'a'.repeat(60)}c`)).toBe(true);
    });

    it('many globstars, deep paths and a large class stay bounded', () => {
      const excluded = globMatcher([
        `${'**/'.repeat(80)}z`,
        `${'*'.repeat(200)}q`,
        `[${'a-z'.repeat(80)}]x`,
      ]);
      const deep = Array.from({ length: 500 }, () => 'a').join('/');
      expect(quickly(() => expect(excluded(deep)).toBe(false), 1000)).toBe(true);
      expect(excluded(`${deep}/z`)).toBe(true);
      expect(excluded('q')).toBe(true);
      expect(excluded('bx')).toBe(true);
    });

    it(`reads the first ${String(MAX_EXCLUDE_PATTERNS)} patterns only: 10,000 patterns against 1,000 paths`, () => {
      const patterns = Array.from({ length: 10_000 }, (_, index) => `**/p${String(index)}*q`);
      const paths = Array.from({ length: 1000 }, (_, index) => `src/deep/er/p${String(index)}x.ts`);
      let hidden = 0;
      expect(
        quickly(() => {
          const excluded = globMatcher(patterns);
          for (const path of paths) if (excluded(path)) hidden++;
        }, 5000),
      ).toBe(true);
      // None of the names ends with q; the pattern past the cap hides nothing even if it would.
      expect(hidden).toBe(0);
      const capped = globMatcher([...Array<string>(MAX_EXCLUDE_PATTERNS).fill('none'), 'src']);
      expect(capped('src/a.ts')).toBe(false);
      expect(globMatcher(['src'])('src/a.ts')).toBe(true);
    });

    it('a pattern past the length cap, or with too many brace alternatives, hides nothing', () => {
      expect(globMatcher([`src${'*'.repeat(MAX_EXCLUDE_PATTERN_LENGTH)}`])('src/a')).toBe(false);
      expect(globMatcher([`src${'*'.repeat(MAX_EXCLUDE_PATTERN_LENGTH - 3)}`])('src/a')).toBe(true);
      // 2^5 = 32 alternatives are read, 2^6 = 64 are not.
      const braces = (count: number) => '{a,b}'.repeat(count);
      expect(braceAlternatives(braces(5))).toHaveLength(MAX_GLOB_ALTERNATIVES);
      expect(globMatcher([braces(5)])('ababa/x')).toBe(true);
      expect(braceAlternatives(braces(6))).toBeUndefined();
      expect(globMatcher([braces(6)])('ababab/x')).toBe(false);
      expect(quickly(() => braceAlternatives(braces(60)), 1000)).toBe(true);
      // Nested braces.
      expect(braceAlternatives('{a,{b,c}}d')?.sort()).toEqual(['ad', 'bd', 'cd']);
      expect(globMatcher(['{out,{dist,build}}'])('build/x')).toBe(true);
    });

    it('counts each glob once: duplicate alternatives and runs of ** are one', () => {
      expect(braceAlternatives('{a,a}'.repeat(6))).toEqual(['aaaaaa']);
      expect(braceAlternatives('{x,x,x}{y,y}')).toEqual(['xy']);
      // 99 patterns that are the same 32 globs, then one more: the budget has room for it.
      const same = Array.from({ length: MAX_EXCLUDE_PATTERNS - 1 }, () => '{a,b}'.repeat(5));
      expect(globMatcher([...same, 'last'])('last/x')).toBe(true);
      // `**/**/**/x` is `**/x`.
      const collapsed = globMatcher(['**/**/**/x', `${'**/'.repeat(80)}y`, 'a/**/**/b']);
      expect(collapsed('x')).toBe(true);
      expect(collapsed('p/q/x/r')).toBe(true);
      expect(collapsed('p/y')).toBe(true);
      expect(collapsed('a/b')).toBe(true);
      expect(collapsed('a/p/q/b/c')).toBe(true);
      expect(collapsed('p/a/b')).toBe(false);
    });

    it(`at most ${String(MAX_EXCLUDE_GLOBS)} globs and ${String(MAX_EXCLUDE_GLOB_TEXT)} characters: the pattern past it and all after it hide nothing`, () => {
      // 8 patterns of 32 alternatives are 256 globs; the 9th goes past the budget.
      const braced = (index: number) => `${'{a,b}'.repeat(5)}x${String(index)}`;
      const globs = globMatcher([...Array.from({ length: 9 }, (_, index) => braced(index)), 'z']);
      expect(globs('aaaaax7/f')).toBe(true);
      expect(globs('bababx0')).toBe(true);
      expect(globs('aaaaax8/f')).toBe(false);
      expect(globs('z/f')).toBe(false);
      // 32 patterns of 255 characters are 8,160; the 33rd goes past 8,192.
      const long = (index: number) => `${String(index).padStart(3, '0')}${'x'.repeat(252)}`;
      const text = globMatcher([...Array.from({ length: 34 }, (_, index) => long(index)), 'z']);
      expect(text(long(0))).toBe(true);
      expect(text(`${long(31)}/f`)).toBe(true);
      expect(text(long(32))).toBe(false);
      expect(text(long(33))).toBe(false);
      expect(text('z')).toBe(false);
    });

    it(`a step of more than ${String(MAX_EXCLUDE_STEP_WORK)} comparisons gives up: that path and all below it are not hidden`, () => {
      // `?` makes the piece between the stars compared one place at a time: for a name of 255
      // characters about 150 places of 102 characters.
      const piece = `?${'a'.repeat(100)}b`;
      const costly = globMatcher([`**/*${piece}*`, '**/kept']);
      const name = 'a'.repeat(255);
      expect(quickly(() => expect(costly(name)).toBe(false), 1000)).toBe(true);
      // Below a folder that gave up nothing is hidden, not even what would match.
      expect(costly(`${name}/x${'a'.repeat(100)}b`)).toBe(false);
      expect(costly(`${name}/kept`)).toBe(false);
      // A short name is matched as usual.
      expect(costly(`x${'a'.repeat(100)}b`)).toBe(true);
      expect(costly(`src/x${'a'.repeat(100)}b/f`)).toBe(true);
      expect(costly('src/kept')).toBe(true);
    });

    it(`keeps what a folder reached: many files per folder, and more than ${String(MAX_EXCLUDE_FOLDERS)} folders`, () => {
      const excluded = globMatcher(['**/node_modules', '**/*.log', 'build', 'src/**/gen']);
      for (let index = 0; index < MAX_EXCLUDE_FOLDERS + 10; index++) {
        const folder = `d${String(index)}`;
        expect(excluded(`${folder}/node_modules/x.js`)).toBe(true);
        expect(excluded(`${folder}/src/a.ts`)).toBe(false);
        expect(excluded(`${folder}/src/a.log`)).toBe(true);
      }
      expect(excluded('build/x')).toBe(true);
      expect(excluded('d1/build/x')).toBe(false);
      expect(excluded('src/a/b/gen/c.ts')).toBe(true);
      expect(excluded('src/a/b/c.ts')).toBe(false);
      expect(excluded('d1\\node_modules\\x.js')).toBe(true);
      // The folder `src` itself: not hidden, and the files in it after it.
      expect(excluded('src')).toBe(false);
      expect(excluded('src/gen')).toBe(true);
    });

    it('the worst case: 100 patterns of 32 alternatives against 5,000 paths, and a path of 16 segments of 255 characters', () => {
      // Three kinds, each with 32 brace alternatives and at the length cap: stars in a row, a long
      // piece found with indexOf, and a long piece with `?` compared place by place.
      const attack = (index: number) => {
        const head = `**/${'{a,b}'.repeat(5)}${String(index)}`;
        const room = MAX_EXCLUDE_PATTERN_LENGTH - head.length - 3;
        const kind = index % 3;
        if (kind === 0) return `${head}${'*a'.repeat(Math.floor(room / 2))}*c`;
        if (kind === 1) return `${head}*${'a'.repeat(room - 1)}b*`;
        return `${head}*?${'a'.repeat(room - 2)}b*`;
      };
      // Many short ones instead: 99 globs that each compare 25 characters at every place.
      const short = (index: number) => `**/*?${'a'.repeat(22)}${String(index).padStart(3, '0')}b*`;
      const sets = [
        Array.from({ length: 99 }, (_, index) => attack(index)),
        ...[0, 1, 2].map((kind) =>
          Array.from({ length: 99 }, (_, index) => attack(index * 3 + kind)),
        ),
        Array.from({ length: 99 }, (_, index) => short(index)),
      ];
      const paths = Array.from(
        { length: 5000 },
        (_, index) => `d${String(index % 50)}/${'a'.repeat(250)}${String(index)}`,
      );
      const attacker = Array.from({ length: 16 }, () => 'a'.repeat(255)).join('/');
      for (const set of sets) {
        const patterns = ['**/node_modules', ...set];
        expect(patterns.every((pattern) => pattern.length <= MAX_EXCLUDE_PATTERN_LENGTH)).toBe(
          true,
        );
        let hidden = 0;
        const started = performance.now();
        let time = 0;
        const excluded = globMatcher(patterns, () => time);
        for (const path of paths) if (excluded(path)) hidden++;
        expect(excluded(attacker)).toBe(false);
        expect(performance.now() - started).toBeLessThan(3000);
        expect(hidden).toBe(0);
        // The work may have run out on the way; 10 s later it is back.
        time += 10_000;
        expect(excluded('x/node_modules/y')).toBe(true);
      }
    });

    describe(`the work of all tests together: at most ${String(MAX_EXCLUDE_WORK)} at once`, () => {
      // 32 globs of `**/a/**/a/…/zNN` at the length cap (8,096 characters): every `a` segment
      // reaches more places, so each folder below costs a step of thousands of places.
      const chains = Array.from({ length: 32 }, (_, index) =>
        `${'**/a/'.repeat(50)}z${String(index).padStart(2, '0')}`.slice(0, 256),
      );
      const top = Array.from({ length: 60 }, () => 'a').join('/');
      const bounded = (paths: (index: number) => string, count: number) => {
        let time = 0;
        const excluded = globMatcher(['**/node_modules', ...chains], () => time);
        const started = performance.now();
        for (let index = 0; index < count; index++) excluded(paths(index));
        expect(performance.now() - started).toBeLessThan(3000);
        return {
          excluded,
          later: (ms: number) => {
            time += ms;
          },
        };
      };

      it('50,000 files in one folder 60 deep, in their own folders, under 5 folders each', () => {
        bounded((index) => `${top}/f${String(index)}`, 50_000);
        bounded((index) => `${top}/d${String(index)}/f`, 50_000);
        bounded((index) => `${top}/d${String(index)}/e/f/g/h/f`, 50_000);
      });

      it('250,000 folders: the work runs out, nothing is hidden, then it comes back', () => {
        const { excluded, later } = bounded((index) => `${top}/d${String(index)}/f`, 250_000);
        // Out of work: not even what matches is hidden, and nothing is kept for it.
        expect(excluded('node_modules/x')).toBe(false);
        // A tenth comes back per second.
        later(1000);
        expect(excluded('node_modules/x')).toBe(true);
        expect(excluded('b/node_modules/c')).toBe(true);
      });

      it('3 chains of 2,000 folders, files alternating between them (what is kept starts again)', () => {
        const deep = ['a', 'b', 'c'].map((head) =>
          [head, ...Array.from({ length: 1999 }, () => 'a')].join('/'),
        );
        bounded((index) => `${deep[index % 3] as string}/f${String(index)}`, 3000);
      });

      it('0 and 1 path, and a path of 4,000 segments', () => {
        const { excluded } = bounded(() => '', 0);
        expect(excluded('')).toBe(false);
        expect(excluded('node_modules')).toBe(true);
        const long = Array.from({ length: 4000 }, () => 'q').join('/');
        expect(excluded(long)).toBe(false);
        expect(excluded(`${long}/node_modules`)).toBe(true);
      });
    });

    it(`a step that reaches more than ${String(MAX_EXCLUDE_LIVE)} places gives up: that path and all below it are not hidden`, () => {
      const chain = `${'**/a/'.repeat(50)}z`;
      // One such glob reaches about 100 places at most: matched as usual.
      const one = globMatcher([chain]);
      const path = `${Array.from({ length: 50 }, () => 'a').join('/')}/z`;
      expect(one(path)).toBe(true);
      expect(one(`x/${path}/y`)).toBe(true);
      // 32 of them (`zNN`) reach more than 1,024 places after a few `a` segments.
      const many = globMatcher(
        Array.from({ length: 32 }, (_, index) => `${chain}${String(index).padStart(2, '0')}`),
      );
      expect(many(`${path}00`)).toBe(false);
      expect(many(`${path}00/y`)).toBe(false);
      expect(many('a/z00')).toBe(false);
    });

    it(`keeps at most ${String(MAX_EXCLUDE_KEPT)} places for its folders, then starts again: still right`, () => {
      // 8 patterns of 32 alternatives: 256 globs `**/aNxM/**/b`, 512 places for every folder.
      const alternatives = `{${Array.from({ length: 32 }, (_, index) => String(index)).join(',')}}`;
      const patterns = Array.from(
        { length: 8 },
        (_, index) => `**/a${alternatives}x${String(index)}/**/b`,
      );
      expect(patterns.every((pattern) => pattern.length <= MAX_EXCLUDE_PATTERN_LENGTH)).toBe(true);
      let time = 0;
      const excluded = globMatcher(patterns, () => time);
      const folders = Math.ceil(MAX_EXCLUDE_KEPT / 512) + 500;
      for (let index = 0; index < folders; index++) {
        expect(excluded(`d${String(index)}/f`)).toBe(false);
        time += 1;
      }
      for (const index of [0, 5, folders - 1]) {
        expect(excluded(`d${String(index)}/a3x2/q/b`)).toBe(true);
        expect(excluded(`d${String(index)}/a31x7/b/c`)).toBe(true);
        expect(excluded(`d${String(index)}/a3x8/q/b`)).toBe(false);
        expect(excluded(`d${String(index)}/c/b`)).toBe(false);
      }
    });
  });
});

describe('MentionIndex (SPEC-CHAT-09, decision 4.1 a)', () => {
  it('0 results: an empty workspace, and a query that matches nothing', async () => {
    expect(await search(new MentionIndex(fakeHost().host), '')).toEqual([]);
    const index = new MentionIndex(fakeHost({ files: ['src/a.ts'] }).host);
    expect(await search(index, 'zzz')).toEqual([]);
  });

  it('1 result: the file, as a target with its path and its label', async () => {
    const index = new MentionIndex(fakeHost({ files: ['src/a.ts', 'lib/b.ts'] }).host);
    expect(await search(index, 'a.ts')).toEqual([
      { kind: 'file', path: at('src/a.ts'), label: 'src/a.ts' },
    ]);
  });

  it('lists the folders the files are in, with a slash; not the workspace folder', async () => {
    const index = new MentionIndex(fakeHost({ files: ['src/ui/a.ts', 'b.ts'] }).host);
    expect(labels(await search(index, ''))).toEqual(['b.ts', 'src/', 'src/ui/', 'src/ui/a.ts']);
    expect(await search(index, 'ui/')).toContainEqual({
      kind: 'folder',
      path: at('src/ui'),
      label: 'src/ui/',
    });
  });

  it('50 results at most, of 120 that match', async () => {
    const index = new MentionIndex(fakeHost({ files: files(120) }).host);
    const found = await search(index, 'file');
    expect(found).toHaveLength(MAX_MENTION_RESULTS);
    expect(found.every((target) => target.kind === 'file')).toBe(true);
  });

  it('names the workspace folder first in a multi-root workspace', async () => {
    const { host } = fakeHost({
      files: ['a.ts'],
      folders: [
        { name: 'front', path: ROOT },
        { name: 'back', path: '/other' },
      ],
    });
    expect(labels(await search(new MentionIndex(host), 'a'))).toEqual(['front/a.ts']);
  });

  describe('subagents (FR-SUB-06)', () => {
    const agents = Array.from({ length: 30 }, (_, index) => ({
      name: `agent${String(index)}`,
      description: `Does thing ${String(index)}`,
    }));

    it('30 subagents and many files: each group gets 25, files first', async () => {
      const index = new MentionIndex(fakeHost({ files: files(100), agents }).host);
      const found = await search(index, '');
      expect(found).toHaveLength(MAX_MENTION_RESULTS);
      expect(found.slice(0, MIN_GROUP_RESULTS).every((target) => target.kind !== 'agent')).toBe(
        true,
      );
      expect(found.slice(MIN_GROUP_RESULTS).every((target) => target.kind === 'agent')).toBe(true);
    });

    it('30 subagents and 3 files: all 33', async () => {
      const index = new MentionIndex(
        fakeHost({ files: files(3, (at) => `f${String(at)}.ts`), agents }).host,
      );
      const found = await search(index, '');
      expect(found).toHaveLength(33);
      expect(found.filter((target) => target.kind === 'agent')).toHaveLength(30);
    });

    it('1 subagent matches its name; one that does not match is not offered', async () => {
      const index = new MentionIndex(
        fakeHost({ agents: [{ name: 'reviewer', description: 'Reviews' }, { name: 'docs' }] }).host,
      );
      expect(await search(index, 'rev')).toEqual([
        { kind: 'agent', name: 'reviewer', description: 'Reviews' },
      ]);
    });

    it('the webview gets the key, the kind, the label and a cut description', () => {
      expect(viewMention({ kind: 'agent', name: 'r', description: 'x'.repeat(400) }, '3')).toEqual({
        key: '3',
        kind: 'agent',
        label: 'r',
        description: `${'x'.repeat(299)}…`,
      });
      expect(viewMention({ kind: 'file', path: '/w/a.ts', label: 'a.ts' }, 'a')).toEqual({
        key: 'a',
        kind: 'file',
        label: 'a.ts',
      });
    });
  });

  describe('the filters: ignored, hidden, excluded, confined', () => {
    // SPEC-CHAT-09 AC-3
    it('an ignored file is not offered; the answer is kept until a .gitignore changes', async () => {
      const fake = fakeHost({
        files: ['ignored.txt', 'kept.txt'],
        ignored: new Set([at('ignored.txt')]),
      });
      const index = new MentionIndex(fake.host);
      expect(labels(await search(index, 'txt'))).toEqual(['kept.txt']);
      expect(labels(await search(index, 'txt'))).toEqual(['kept.txt']);
      expect(fake.ignoredAsked).toHaveLength(1);
      index.ignoreRulesChanged();
      await search(index, 'txt');
      expect(fake.ignoredAsked).toHaveLength(2);
    });

    it('a path Git has a repository for but no answer about is not offered (fails closed), not kept, asked again', async () => {
      const options: FakeOptions = { files: ['a.txt', 'ignored.txt'], ignored: 'unknown' };
      const fake = fakeHost(options);
      const index = new MentionIndex(fake.host);
      expect(await search(index, 'txt')).toEqual([]);
      expect(await search(index, 'txt')).toEqual([]);
      expect(fake.ignoredAsked).toHaveLength(2);
      // Git answers later: the answers apply and are kept.
      options.ignored = new Set([at('ignored.txt')]);
      expect(labels(await search(index, 'txt'))).toEqual(['a.txt']);
      expect(labels(await search(index, 'txt'))).toEqual(['a.txt']);
      expect(fake.ignoredAsked).toHaveLength(3);
    });

    it('no Git or no repository: offered without an answer, not kept, asked again', async () => {
      const options: FakeOptions = { files: ['a.txt', 'ignored.txt'], ignored: 'no-repository' };
      const fake = fakeHost(options);
      const index = new MentionIndex(fake.host);
      expect(labels(await search(index, 'txt'))).toEqual(['a.txt', 'ignored.txt']);
      expect(labels(await search(index, 'txt'))).toEqual(['a.txt', 'ignored.txt']);
      expect(fake.ignoredAsked).toHaveLength(2);
      // The repository opened: its answers apply.
      options.ignored = new Set([at('ignored.txt')]);
      expect(labels(await search(index, 'txt'))).toEqual(['a.txt']);
    });

    it('a host that fails, or an answer that leaves paths out, is unknown: nothing offered, asked again', async () => {
      for (const none of ['fails', 'missing'] as const) {
        const options: FakeOptions = { files: ['a.txt'], ignored: none };
        const fake = fakeHost(options);
        const index = new MentionIndex(fake.host);
        expect(await search(index, 'a')).toEqual([]);
        await search(index, 'a');
        expect(fake.ignoredAsked).toHaveLength(2);
        options.ignored = new Set();
        expect(labels(await search(index, 'a'))).toEqual(['a.txt']);
        expect(labels(await search(index, 'a'))).toEqual(['a.txt']);
        expect(fake.ignoredAsked).toHaveLength(3);
      }
    });

    it('unknown with a repository: 0, 1, 50 and 200 candidates are all withheld, each asked once per query', async () => {
      for (const count of [0, 1, 50, 200]) {
        const fake = fakeHost({ files: files(count), ignored: 'unknown' });
        expect(await search(new MentionIndex(fake.host), 'file')).toEqual([]);
        // The refused ones make room for the next: every candidate is asked, none twice.
        const asked = fake.ignoredAsked.flat();
        expect(asked).toHaveLength(count);
        expect(new Set(asked).size).toBe(count);
      }
    });

    it('Git is asked only about paths without a link above them: one beyond a link by its target', async () => {
      // `git check-ignore` fails for `lnk/a.ts` (beyond a link), and with it the whole batch: the
      // ignored secrets.json next to it would be unknown (and so would every path of the batch).
      const fake = fakeHost({
        files: ['lnk/a.ts', 'notes.txt', 'secrets.json', 'plain.ts'],
        links: { 'lnk/a.ts': 'src/a.ts', 'notes.txt': 'env.txt' },
        ignored: new Set([at('secrets.json')]),
      });
      const found = labels(await search(new MentionIndex(fake.host), ''));
      expect(found).toEqual(expect.arrayContaining(['lnk/a.ts', 'notes.txt', 'plain.ts']));
      expect(found).not.toContain('secrets.json');
      const asked = fake.ignoredAsked.flat();
      expect(asked).not.toContain(at('lnk/a.ts'));
      expect(asked).toEqual(
        expect.arrayContaining([
          at('src/a.ts'),
          at('env.txt'),
          at('notes.txt'),
          at('secrets.json'),
          at('plain.ts'),
        ]),
      );
    });

    it('an excluded file, or one in .git, of the list is never offered; a hidden one Git does not ignore is (#220)', async () => {
      const index = new MentionIndex(
        fakeHost({
          files: ['.env', '.hidden/a.ts', 'node_modules/x/a.ts', '.git/a', 'src/a.ts'],
          excluded: (relative) => relative.startsWith('node_modules'),
          ignored: new Set([at('.env')]),
        }).host,
      );
      expect(labels(await search(index, 'a'))).toEqual(['src/a.ts', '.hidden/a.ts']);
      expect(await search(index, 'env')).toEqual([]);
    });

    it('a path the resolver refuses (a link out of the workspace) is never offered; the next fills in', async () => {
      const fake = fakeHost({
        files: files(60),
        outside: new Set([at('src/file0.ts'), at('src/file1.ts')]),
      });
      const found = await search(new MentionIndex(fake.host), 'file');
      expect(found).toHaveLength(MAX_MENTION_RESULTS);
      expect(labels(found)).not.toContain('src/file0.ts');
      expect(labels(found)).not.toContain('src/file1.ts');
      // Only what is offered is checked, and the refused ones make room for one more slice.
      expect(fake.checked.length).toBeLessThanOrEqual(MAX_MENTION_RESULTS + MIN_CONFINE_SLICE);
    });

    it('a link in the workspace is judged by its target: hidden, excluded or ignored targets are not offered', async () => {
      const fake = fakeHost({
        files: ['notes.txt', 'cfg/config', 'out.txt', 'old.txt', 'docs.txt', 'plain.txt'],
        links: {
          'notes.txt': '.env',
          'cfg/config': '.git/config',
          cfg: '.git',
          'out.txt': 'build/out.txt',
          'old.txt': 'ignored/old.txt',
          'docs.txt': 'shared/docs.txt',
        },
        excluded: (relative) => relative.startsWith('build'),
        ignored: new Set([at('ignored/old.txt')]),
      });
      const found = await search(new MentionIndex(fake.host), '');
      // The link to a plain file in the workspace stays, under its own name.
      expect(labels(found)).toEqual(['docs.txt', 'plain.txt']);
      // The target is asked of Git, not only the link.
      expect(fake.ignoredAsked.flat()).toContain(at('ignored/old.txt'));
    });

    it('a link whose target Git gives no answer for is not offered, and is asked again', async () => {
      const fake = fakeHost({
        files: ['old.txt'],
        links: { 'old.txt': 'ignored/old.txt' },
        ignored: 'unknown',
      });
      const index = new MentionIndex(fake.host);
      expect(await search(index, '')).toEqual([]);
      await search(index, '');
      expect(
        fake.ignoredAsked.flat().filter((path) => path === at('ignored/old.txt')),
      ).toHaveLength(2);
    });

    it('a name with a hidden character (bidi, zero-width, a Unicode tag) is never offered', async () => {
      const spoofed = [
        'src/evil\u202Egnp.ts',
        'src/zero\u200Bwidth.ts',
        `src/tag${String.fromCodePoint(0xe0041, 0xe0042)}.ts`,
        'src/bell\u0007.ts',
        'src/bom\uFEFF.ts',
      ];
      const fake = fakeHost({
        files: [...spoofed, 'src/plain.ts', `dir\u202E/a.ts`],
      });
      const index = new MentionIndex(fake.host);
      expect(labels(await search(index, ''))).toEqual(['src/', 'src/plain.ts']);
      expect(index.size).toBe(1);
      await index.created(at('src/new\u2066.ts'), () => Promise.resolve(true));
      expect(index.size).toBe(1);
      // The finder's entries past the cap too.
      const capped = new MentionIndex(
        fakeHost({
          files: ['a.ts', 'b.ts'],
          find: () => [
            { path: at('src/found\u200D.ts'), kind: 'file' },
            { path: at('src/found.ts'), kind: 'file' },
          ],
        }).host,
        1,
      );
      expect(labels(await search(capped, 'found'))).toEqual(['src/found.ts']);
      expect(index.size).toBe(1);
    });

    it('a subagent whose name has a hidden character is not offered; a description shows them as escapes', async () => {
      const index = new MentionIndex(
        fakeHost({
          agents: [
            { name: 'review\u202Eer' },
            { name: `docs${String.fromCodePoint(0xe0069)}` },
            { name: 'plain', description: 'Says \u202Eno\u200B here' },
          ],
        }).host,
      );
      const found = await search(index, '');
      expect(found).toEqual([
        { kind: 'agent', name: 'plain', description: 'Says \u202Eno\u200B here' },
      ]);
      expect(viewMention(found[0] as MentionTarget, '0')).toEqual({
        key: '0',
        kind: 'agent',
        label: 'plain',
        description: 'Says \\u{202E}no\\u{200B} here',
      });
    });
  });

  describe('hidden files and folders: offered when Git says they are not ignored (#220)', () => {
    it('.prettierrc.json and .github/ tracked: offered; .env in .gitignore: not; visible ones first', async () => {
      const fake = fakeHost({
        files: ['.prettierrc.json', '.env', '.github/workflows/ci.yml', 'src/a.ts'],
        ignored: new Set([at('.env')]),
      });
      const index = new MentionIndex(fake.host);
      expect(labels(await search(index, 'prettierrc'))).toEqual(['.prettierrc.json']);
      expect(await search(index, 'env')).toEqual([]);
      expect(labels(await search(index, 'ci.yml'))).toEqual(['.github/workflows/ci.yml']);
      expect(labels(await search(index, ''))).toEqual([
        'src/',
        '.github/',
        '.prettierrc.json',
        'src/a.ts',
        '.github/workflows/',
        '.github/workflows/ci.yml',
      ]);
      // Visible files listed first, the hidden ones in the room left.
      expect(fake.listed).toEqual([MAX_INDEX_FILES + 1]);
      expect(fake.listedHidden).toEqual([MAX_INDEX_FILES - 1 + 1]);
      expect(index.hiddenIncomplete).toBe(false);
    });

    it('.git/config, sub/.git/x, a .git file, .GIT and .git. are never offered nor asked of Git, even if listed', async () => {
      const inGit = ['.git/config', '.git/HEAD', 'sub/.git/x', 'mod/.git', '.GIT/y', '.git./z'];
      const fake = fakeHost({
        files: [...inGit, 'a.ts', '.gitignore'],
        find: () => inGit.map((path) => ({ path: at(path), kind: 'file' as const })),
      });
      const index = new MentionIndex(fake.host);
      expect(labels(await search(index, ''))).toEqual(['a.ts', '.gitignore']);
      expect(await search(index, 'config')).toEqual([]);
      expect(index.size).toBe(2);
      // The watcher does not look at them.
      const isFile = vi.fn(() => Promise.resolve(true));
      await index.created(at('.git/objects/ab'), isFile);
      await index.created(at('deep/er/.git/index'), isFile);
      expect(isFile).not.toHaveBeenCalled();
      // Nor does the finder past the cap bring them in.
      const capped = new MentionIndex(
        fakeHost({
          files: ['a.ts', 'b.ts'],
          find: () => inGit.map((path) => ({ path: at(path), kind: 'file' as const })),
        }).host,
        1,
      );
      expect(await search(capped, 'g')).toEqual([]);
      expect(
        [...fake.ignoredAsked.flat()].filter((path) => /\/\.git[./]|\/\.GIT\//.test(`${path}/`)),
      ).toEqual([]);
    });

    it('no repository, no Git: a hidden file is not offered, a visible one is', async () => {
      const fake = fakeHost({
        files: ['.prettierrc.json', '.github/ci.yml', 'src/a.ts'],
        ignored: 'no-repository',
      });
      expect(labels(await search(new MentionIndex(fake.host), ''))).toEqual(['src/', 'src/a.ts']);
      // One path of many without a repository (a nested folder Git does not know): that one only.
      const mixed = fakeHost({
        files: ['.prettierrc.json', '.editorconfig', 'src/a.ts'],
        ignored: (path) => (path === at('.editorconfig') ? 'no-repository' : 'not-ignored'),
      });
      expect(labels(await search(new MentionIndex(mixed.host), ''))).toEqual([
        'src/',
        '.prettierrc.json',
        'src/a.ts',
      ]);
    });

    it('Git fails, gives no answer, or leaves the path out: a hidden file is not offered, then is once Git answers', async () => {
      for (const none of ['fails', 'unknown', 'missing'] as const) {
        const options: FakeOptions = { files: ['.prettierrc.json'], ignored: none };
        const index = new MentionIndex(fakeHost(options).host);
        expect(await search(index, 'prettier')).toEqual([]);
        options.ignored = new Set();
        expect(labels(await search(index, 'prettier'))).toEqual(['.prettierrc.json']);
      }
    });

    it('0, 1 and 1,000 hidden files: all in the index; 50 offered at most; visible ones first for the same score', async () => {
      for (const count of [0, 1, 1000]) {
        const hidden = files(count, (n) => `.cfg/h${String(n)}.json`);
        const index = new MentionIndex(fakeHost({ files: [...hidden, 'src/a.ts'] }).host);
        const found = labels(await search(index, 'h'));
        expect(index.size).toBe(count + 1);
        expect(found).toHaveLength(Math.min(count, MAX_MENTION_RESULTS));
        if (count > 0) expect(found[0]).toBe('.cfg/h0.json');
        // The folder of 1,000 entries is past `MAX_HIDDEN_FOLDER_ENTRIES` (#242): not offered.
        const folder = count > 0 && count <= MAX_HIDDEN_FOLDER_ENTRIES;
        const all = labels(await search(index, ''));
        expect(all.slice(0, folder ? 2 : 1)).toEqual(folder ? ['src/', '.cfg/'] : ['src/']);
        expect(all[folder ? 2 : 1]).toBe('src/a.ts');
      }
    });

    it('a hidden and a visible path of the same score: the visible one first', async () => {
      const index = new MentionIndex(fakeHost({ files: ['.ab/c.ts', 'xab/c.ts'] }).host);
      expect(labels(await search(index, 'c.ts'))).toEqual(['xab/c.ts', '.ab/c.ts']);
    });

    it('a hidden folder of 50,000 files (the cap): every visible file stays, ignored hidden matches crowd none out, the finder fills in', async () => {
      const venv = files(MAX_INDEX_FILES, (n) => `.venv/lib/m${String(n)}.py`);
      const visible = files(10, (n) => `src/am1_${String(n)}.ts`);
      const fake = fakeHost({
        files: [...venv, ...visible, '.github/ci.yml'],
        ignored: (path) => (path.startsWith(at('.venv')) ? 'ignored' : 'not-ignored'),
        find: () => [
          { path: at('.github/ci.yml'), kind: 'file' },
          { path: at('.venv/lib/m1.py'), kind: 'file' },
          { path: at('.git/config'), kind: 'file' },
        ],
      });
      const index = new MentionIndex(fake.host);
      // An empty query: the index alone, the visible files and folders first.
      expect(labels(await search(index, ''))).toEqual(['src/', ...visible]);
      expect(fake.found).toEqual([]);
      expect(index.size).toBe(MAX_INDEX_FILES);
      expect(index.incomplete).toBe(false);
      expect(index.hiddenIncomplete).toBe(true);
      expect(fake.listedHidden).toEqual([MAX_INDEX_FILES - 10 + 1]);
      // 11,111 hidden names start with "m1" (each ignored), and score above every visible match.
      expect(labels(await search(index, 'm1')).sort()).toEqual([...visible].sort());
      // A hidden file the index has no room for comes from the finder.
      expect(labels(await search(index, 'ci.yml'))).toEqual(['.github/ci.yml']);
      expect(fake.found).toHaveLength(2);
    });

    it('a hidden path of 256 characters, and a hidden name of 255, are offered', async () => {
      const long = `.${'a'.repeat(250)}/b.ts`;
      const name = `.${'x'.repeat(254)}`;
      expect(long).toHaveLength(256);
      const index = new MentionIndex(fakeHost({ files: [long, name] }).host);
      expect(labels(await search(index, 'b.ts'))).toEqual([long]);
      expect(labels(await search(index, 'xxxx'))).toEqual([name]);
    });

    it('links: a link to .git or to a hidden target is not offered; a hidden link is only with an answer about itself', async () => {
      const fake = fakeHost({
        files: ['.prettierrc.json', 'alias.json', 'cfg/config', '.alias', '.far', 'plain.txt'],
        links: {
          // A visible name for a hidden file Git does not ignore: the target rule stays.
          'alias.json': '.prettierrc.json',
          cfg: '.git',
          'cfg/config': '.git/config',
          // A hidden link next to its target: Git answers about both.
          '.alias': 'plain.txt',
          // A hidden link to another folder: Git is asked about the target only.
          '.far': 'sub/plain.txt',
        },
      });
      expect(labels(await search(new MentionIndex(fake.host), ''))).toEqual([
        'plain.txt',
        '.alias',
        '.prettierrc.json',
      ]);
    });

    it('the watcher: a hidden file comes and is offered; in a full index a visible file takes the place of a hidden one', async () => {
      const index = new MentionIndex(fakeHost({ files: ['a.ts', '.h'] }).host, 2);
      await search(index, '');
      expect(index.hiddenIncomplete).toBe(false);
      await index.created(at('b.ts'), () => Promise.resolve(true));
      expect(labels(await search(index, ''))).toEqual(['a.ts', 'b.ts']);
      expect(index.hiddenIncomplete).toBe(true);
      expect(index.incomplete).toBe(false);
      // A hidden one does not go in now; a visible one with no hidden one to drop: incomplete.
      await index.created(at('.k'), () => Promise.resolve(true));
      expect(index.size).toBe(2);
      await index.created(at('c.ts'), () => Promise.resolve(true));
      expect(index.incomplete).toBe(true);
      // Room for it: a hidden file comes, and a hidden folder goes with its files.
      const roomy = new MentionIndex(fakeHost({ files: ['a.ts'] }).host);
      await search(roomy, '');
      await roomy.created(at('.github/new.yml'), () => Promise.resolve(true));
      expect(labels(await search(roomy, 'new'))).toEqual(['.github/new.yml']);
      roomy.deleted(at('.github'));
      expect(labels(await search(roomy, ''))).toEqual(['a.ts']);
    });
  });

  describe('hidden files: kept answers, listings, crowding and load (security review of #220)', () => {
    it('a "not ignored" is kept 30 s, a hidden file\'s and a visible file\'s alike (#242: the watcher misses rule files); "ignored" until the rules change', async () => {
      let clock = 1_000;
      const options: FakeOptions = { files: ['.prettierrc.json', 'src/a.json', 'b.json'] };
      options.ignored = new Set([at('b.json')]);
      const fake = fakeHost(options);
      const index = new MentionIndex(fake.host, MAX_INDEX_FILES, INDEX_LIST_TIMEOUT_MS, {
        now: () => clock,
      });
      expect(labels(await search(index, 'json'))).toEqual(['src/a.json', '.prettierrc.json']);
      expect(fake.ignoredAsked).toHaveLength(1);
      // Within the 30 s: kept, Git is not asked (a rule the extension does not see changed: a
      // submodule's or an outside Git directory's info/exclude, `files.watcherExclude`).
      options.ignored = new Set([at('.prettierrc.json'), at('src/a.json')]);
      clock += NOT_IGNORED_ANSWER_TTL_MS - 1;
      expect(labels(await search(index, 'json'))).toEqual(['src/a.json', '.prettierrc.json']);
      expect(fake.ignoredAsked).toHaveLength(1);
      // After it: both are asked again and dropped; b.json's "ignored" is still kept.
      clock += 1;
      expect(await search(index, 'json')).toEqual([]);
      expect(fake.ignoredAsked).toHaveLength(2);
      expect(fake.ignoredAsked[1]?.sort()).toEqual([at('.prettierrc.json'), at('src/a.json')]);
      // The rules changed (a .gitignore, .git/info/exclude, Git's settings): all asked again.
      options.ignored = new Set();
      index.ignoreRulesChanged();
      expect(labels(await search(index, 'json'))).toEqual([
        'b.json',
        'src/a.json',
        '.prettierrc.json',
      ]);
    });

    it('an answer to a question asked before the rules changed is dropped: not kept, not used', async () => {
      const fake = fakeHost({ files: ['.prettierrc.json', 'src/a.ts'] });
      let change = true;
      const host: MentionHost = {
        ...fake.host,
        ignored: (paths) => {
          const answer = fake.host.ignored(paths);
          // A .gitignore changes while Git answers.
          if (change) index.ignoreRulesChanged();
          change = false;
          return answer;
        },
      };
      const index = new MentionIndex(host);
      expect(await search(index, '')).toEqual([]);
      // Nothing was kept: the next query asks again and offers them.
      expect(labels(await search(index, ''))).toEqual(['src/', '.prettierrc.json', 'src/a.ts']);
      expect(fake.ignoredAsked).toHaveLength(2);
    });

    it('a hidden listing that hangs: the visible files answer from the index, the finder fills in, the late listing joins', async () => {
      let deliver: (paths: string[]) => void = () => undefined;
      const fake = fakeHost({
        files: ['src/a.ts', 'src/b.ts'],
        listHidden: () =>
          new Promise((resolve) => {
            deliver = resolve;
          }),
        find: () => [{ path: at('.github/ci.yml'), kind: 'file' }],
      });
      const index = new MentionIndex(fake.host, MAX_INDEX_FILES, INDEX_LIST_TIMEOUT_MS, {
        hiddenListTimeoutMs: 20,
      });
      expect(labels(await search(index, ''))).toEqual(['src/', 'src/a.ts', 'src/b.ts']);
      expect(index.incomplete).toBe(false);
      expect(index.hiddenIncomplete).toBe(true);
      expect(labels(await search(index, 'a.ts'))).toEqual(['src/a.ts']);
      expect(labels(await search(index, 'ci'))).toEqual(['.github/ci.yml']);
      deliver([at('.prettierrc.json')]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(index.hiddenIncomplete).toBe(false);
      expect(index.size).toBe(3);
      expect(labels(await search(index, 'prettier'))).toEqual(['.prettierrc.json']);
    });

    it('500 ignored .venv/release* do not hide a tracked .github/workflows/release.yml; Git refusals are kept out of the next ranking', async () => {
      const venv = files(500, (n) => `.venv/release${String(n)}.py`);
      const fake = fakeHost({
        files: [...venv, '.github/workflows/release.yml'],
        ignored: (path) => (path.startsWith(at('.venv')) ? 'ignored' : 'not-ignored'),
      });
      const index = new MentionIndex(fake.host);
      expect(labels(await search(index, 'release'))).toEqual(['.github/workflows/release.yml']);
      const asks = fake.ignoredAsked.length;
      expect(asks).toBeLessThanOrEqual(
        (MAX_HIDDEN_ROUNDS * MAX_MENTION_CANDIDATES) / MIN_CONFINE_SLICE,
      );
      // The refused ones are known now: the next query finds it at once, without asking Git.
      expect(labels(await search(index, 'release'))).toEqual(['.github/workflows/release.yml']);
      expect(fake.ignoredAsked).toHaveLength(asks);
    });

    it(`2,000 ignored hidden matches: at most ${String(MAX_HIDDEN_ROUNDS)} rounds of candidates are tried`, async () => {
      const venv = files(2000, (n) => `.venv/release${String(n)}.py`);
      const fake = fakeHost({
        files: [...venv, '.github/workflows/release.yml'],
        ignored: (path) => (path.startsWith(at('.venv')) ? 'ignored' : 'not-ignored'),
      });
      expect(await search(new MentionIndex(fake.host), 'release')).toEqual([]);
      expect(fake.ignoredAsked.flat().length).toBeLessThanOrEqual(
        MAX_HIDDEN_ROUNDS * MAX_MENTION_CANDIDATES,
      );
    });

    it('400 candidates on a cold cache that Git cannot answer: a few Git checks, not one per candidate', async () => {
      const fake = fakeHost({
        files: [...files(200), ...files(200, (n) => `.c/file${String(n)}.ts`)],
        ignored: 'unknown',
      });
      expect(await search(new MentionIndex(fake.host), 'file')).toEqual([]);
      expect(fake.ignoredAsked.flat()).toHaveLength(400);
      expect(fake.ignoredAsked.length).toBeLessThanOrEqual(400 / MIN_CONFINE_SLICE);
    });

    it('a workspace folder opened inside .git offers nothing of it', async () => {
      const fake = fakeHost({
        folders: [{ name: 'g', path: at('.git') }],
        list: () => Promise.resolve([at('.git/config'), at('.git/a.txt')]),
      });
      const index = new MentionIndex(fake.host);
      expect(await search(index, '')).toEqual([]);
      expect(index.size).toBe(0);
    });

    it('the same file from the index and the finder comes once (normalized paths, drive letter case)', async () => {
      const fake = fakeHost({
        files: ['src/a.ts', '.h1', '.h2', '.h3'],
        find: () => [
          { path: `${ROOT}/src/./a.ts`, kind: 'file' },
          { path: at('src/a.ts'), kind: 'file' },
        ],
      });
      // Room for 2 of the 3 hidden files: the finder's entries join the index's.
      const index = new MentionIndex(fake.host, 3);
      expect(labels(await search(index, 'a.ts'))).toEqual(['src/a.ts']);
      expect(index.hiddenIncomplete).toBe(true);
      expect(fake.found).toHaveLength(1);
      expect(pathKey('C:\\w\\a.ts')).toBe(pathKey('c:\\w\\a.ts'));
      expect(pathKey('/w/src/./a.ts')).toBe(pathKey('/w/src/a.ts'));
    });
  });

  describe('hardening of hidden files (#242, follow-ups of #220)', () => {
    /**
     * Nested workspace folders: a host whose resolver judges a path by the first folder in order
     * that holds it (as files.ts `FileResolver` does), not the innermost.
     */
    const nestedHost = (
      folders: { name: string; path: string }[],
      options: FakeOptions,
    ): ReturnType<typeof fakeHost> => {
      options.folders = folders;
      const fake = fakeHost(options);
      const relativeOf = (path: string) => {
        const folder = folders.find((each) => path.startsWith(`${each.path}/`));
        return folder ? path.slice(folder.path.length + 1) : path;
      };
      fake.host.checker = () => (path) => {
        fake.checked.push(path);
        const relative = relativeOf(path);
        return Promise.resolve({ path, relative, target: path, targetRelative: relative });
      };
      return fake;
    };

    it('nested workspace folders, 0, 1 and 30: a path hidden for one folder is hidden; without Git\'s "not ignored" it is not offered', async () => {
      for (const count of [0, 1, 30]) {
        const nested = Array.from({ length: count }, (_, n) => ({
          name: `n${String(n)}`,
          path: at(`.n${String(n)}`),
        }));
        // The nested folders first: the resolver sees `x.json` there, a visible path.
        const folders = [...nested, { name: 'w', path: ROOT }];
        const paths = ['a.json', ...nested.map((_, n) => `.n${String(n)}/x.json`)];
        const none = nestedHost(folders, { files: paths, ignored: 'no-repository' });
        // Visible for its own folder, hidden for /w: not offered without Git's answer.
        expect(labels(await search(new MentionIndex(none.host), 'json'))).toEqual(
          count === 0 ? ['a.json'] : ['w/a.json'],
        );
        const tracked = nestedHost(folders, { files: paths });
        const offered = labels(await search(new MentionIndex(tracked.host), 'x.json'));
        expect(offered.sort()).toEqual(nested.map((folder) => `${folder.name}/x.json`).sort());
      }
    });

    it("nested workspace folders: the finder's entry of a path hidden for /w needs Git's answer too", async () => {
      const folders = [
        { name: 'cfg', path: at('.cfg') },
        { name: 'w', path: ROOT },
      ];
      const find = () => [{ path: at('.cfg/x.json'), kind: 'file' as const }];
      for (const ignored of ['no-repository', 'not-ignored'] as const) {
        // A full index of 1 file: the finder answers.
        const fake = nestedHost(folders, {
          files: ['a.ts', 'b.ts'],
          find,
          ignored: () => ignored,
        });
        const index = new MentionIndex(fake.host, 1);
        expect(labels(await search(index, 'x.json'))).toEqual(
          ignored === 'not-ignored' ? ['cfg/x.json'] : [],
        );
      }
    });

    it('nested workspace folders: a "not ignored" is asked again after 30 s, by either view', async () => {
      let clock = 1_000;
      const folders = [
        { name: 'cfg', path: at('.cfg') },
        { name: 'w', path: ROOT },
      ];
      const options: FakeOptions = { files: ['.cfg/x.json'] };
      const fake = nestedHost(folders, options);
      const index = new MentionIndex(fake.host, MAX_INDEX_FILES, INDEX_LIST_TIMEOUT_MS, {
        now: () => clock,
      });
      expect(labels(await search(index, 'x.json'))).toEqual(['cfg/x.json']);
      options.ignored = new Set([at('.cfg/x.json')]);
      clock += NOT_IGNORED_ANSWER_TTL_MS;
      expect(await search(index, 'x.json')).toEqual([]);
    });

    it('a hidden folder is offered only if Git does not ignore any entry of its listing: .vscode/ with .vscode/* and !settings.json is not; settings.json is', async () => {
      const fake = fakeHost({
        files: ['.vscode/settings.json', '.vscode/secret.json', '.github/workflows/ci.yml'],
        ignored: new Set([at('.vscode/secret.json')]),
      });
      const index = new MentionIndex(fake.host);
      expect(labels(await search(index, 'vscode'))).toEqual(['.vscode/settings.json']);
      expect(labels(await search(index, 'github'))).toEqual([
        '.github/',
        '.github/workflows/',
        '.github/workflows/ci.yml',
      ]);
      expect(fake.listedFolders).toContain(at('.vscode'));
      // A visible folder is not listed: its listing is no concern of #242.
      const visible = fakeHost({
        files: ['src/a.ts', 'src/b.env'],
        ignored: new Set([at('src/b.env')]),
      });
      expect(labels(await search(new MentionIndex(visible.host), 'src'))).toEqual([
        'src/',
        'src/a.ts',
      ]);
      expect(visible.listedFolders).toEqual([]);
    });

    it(`a hidden folder of 0, 1, ${String(MAX_HIDDEN_FOLDER_ENTRIES)} and ${String(MAX_HIDDEN_FOLDER_ENTRIES + 1)} tracked entries: offered up to the cap`, async () => {
      for (const count of [0, 1, MAX_HIDDEN_FOLDER_ENTRIES, MAX_HIDDEN_FOLDER_ENTRIES + 1]) {
        const names = Array.from({ length: count }, (_, n) => `e${String(n)}`);
        const fake = fakeHost({
          files: ['.cfg/a.json'],
          entries: (folder) => (folder === at('.cfg') ? names : []),
        });
        const offered = labels(await search(new MentionIndex(fake.host), 'cfg'));
        expect(offered.includes('.cfg/')).toBe(count <= MAX_HIDDEN_FOLDER_ENTRIES);
        expect(offered).toContain('.cfg/a.json');
      }
    });

    it('a hidden folder that cannot be read, or holds a .git: not offered', async () => {
      for (const entries of [() => undefined, () => ['a.json', '.git']]) {
        const fake = fakeHost({ files: ['.cfg/a.json'], entries });
        expect(labels(await search(new MentionIndex(fake.host), 'cfg'))).toEqual(['.cfg/a.json']);
      }
    });

    it('1,000 files in an ignored or a tracked hidden folder: the folder is not offered, and its listing is not asked of Git', async () => {
      const cache = files(1000, (n) => `.cache/f${String(n)}.bin`);
      const listing = Array.from({ length: 1000 }, (_, n) => `x${String(n)}`);
      for (const ignored of [true, false]) {
        const fake = fakeHost({
          files: [...cache, '.github/ci.yml'],
          ignored: (path) => (ignored && path.startsWith(at('.cache')) ? 'ignored' : 'not-ignored'),
          entries: (folder) => (folder === at('.cache') ? listing : []),
        });
        const offered = labels(await search(new MentionIndex(fake.host), 'cache'));
        expect(offered).not.toContain('.cache/');
        if (ignored) expect(offered).toEqual([]);
        else expect(offered).toHaveLength(MAX_MENTION_RESULTS);
        expect(fake.ignoredAsked.flat().filter((path) => path.startsWith(at('.cache/x')))).toEqual(
          [],
        );
        expect(fake.ignoredAsked.flat().length).toBeLessThanOrEqual(
          MAX_HIDDEN_ROUNDS * MAX_MENTION_CANDIDATES,
        );
      }
    });

    it('a hidden file created while the hidden listing is pending joins the index when it comes; one deleted meanwhile does not', async () => {
      for (const count of [0, 1, 30]) {
        let deliver: (paths: string[]) => void = () => undefined;
        const fake = fakeHost({
          files: ['src/a.ts'],
          listHidden: () =>
            new Promise((resolve) => {
              deliver = resolve;
            }),
        });
        const index = new MentionIndex(fake.host, MAX_INDEX_FILES, INDEX_LIST_TIMEOUT_MS, {
          hiddenListTimeoutMs: 20,
        });
        await search(index, '');
        const created = files(count, (n) => `.github/new${String(n)}.yml`);
        for (const each of created) await index.created(at(each), () => Promise.resolve(true));
        await index.created(at('.github/gone.yml'), () => Promise.resolve(true));
        index.deleted(at('.github/gone.yml'));
        // The listing started before them: it lacks them.
        deliver([at('.prettierrc.json')]);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(index.hiddenIncomplete).toBe(false);
        expect(index.size).toBe(2 + count);
        expect(labels(await search(index, 'new')).sort()).toEqual([...created].sort());
        expect(await search(index, 'gone')).toEqual([]);
      }
    });

    it(`more than ${String(MAX_CREATED_WHILE_LISTING)} hidden files created while the listing is pending: the first are kept, the hidden files stay incomplete`, async () => {
      let deliver: (paths: string[]) => void = () => undefined;
      const fake = fakeHost({
        files: ['src/a.ts'],
        listHidden: () =>
          new Promise((resolve) => {
            deliver = resolve;
          }),
      });
      const index = new MentionIndex(fake.host, MAX_INDEX_FILES, INDEX_LIST_TIMEOUT_MS, {
        hiddenListTimeoutMs: 20,
      });
      await search(index, '');
      const created = files(MAX_CREATED_WHILE_LISTING + 1, (n) => `.c/f${String(n)}`);
      for (const each of created) await index.created(at(each), () => Promise.resolve(true));
      deliver([]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(index.size).toBe(1 + MAX_CREATED_WHILE_LISTING);
      expect(index.hiddenIncomplete).toBe(true);
    });

    it(`hidden folders of 100 entries each, 0, 1, 10 and 11 of them: listings of ${String(MAX_LISTED_ENTRIES_PER_ANSWER)} entries per answer at most, the folder past it not offered (security review 1, R3)`, async () => {
      const per = MAX_HIDDEN_FOLDER_ENTRIES;
      const fits = MAX_LISTED_ENTRIES_PER_ANSWER / per;
      for (const count of [0, 1, fits, fits + 1]) {
        const names = Array.from({ length: per }, (_, n) => `e${String(n)}`);
        const fake = fakeHost({
          files: files(count, (n) => `.d${String(n).padStart(2, '0')}/a`),
          entries: () => names,
        });
        const offered = labels(await search(new MentionIndex(fake.host), 'd'));
        const folders = offered.filter((label) => label.endsWith('/'));
        expect(folders).toHaveLength(Math.min(count, fits));
        const listed = fake.ignoredAsked.flat().filter((path) => /\/e\d+$/.test(path));
        expect(listed.length).toBeLessThanOrEqual(MAX_LISTED_ENTRIES_PER_ANSWER);
        expect(fake.listedFolders.length).toBeLessThanOrEqual(fits);
      }
    });

    it('an ignored hidden folder is not listed at all: Git is asked about the folder first (security review 1, R3)', async () => {
      const fake = fakeHost({
        files: ['.cache/a.bin', '.github/ci.yml'],
        ignored: new Set([at('.cache'), at('.cache/a.bin')]),
      });
      expect(labels(await search(new MentionIndex(fake.host), ''))).toEqual([
        '.github/',
        '.github/ci.yml',
      ]);
      expect(fake.listedFolders).toEqual([at('.github')]);
    });

    it('50,000 hidden create events while the listing is pending: no stat past the cap (security review 1, R4)', async () => {
      let deliver: (paths: string[]) => void = () => undefined;
      const fake = fakeHost({
        files: ['src/a.ts'],
        listHidden: () =>
          new Promise((resolve) => {
            deliver = resolve;
          }),
      });
      const index = new MentionIndex(fake.host, MAX_INDEX_FILES, INDEX_LIST_TIMEOUT_MS, {
        hiddenListTimeoutMs: 20,
      });
      await search(index, '');
      const isFile = vi.fn(() => Promise.resolve(true));
      for (let n = 0; n < 50_000; n++) await index.created(at(`.c/f${String(n)}`), isFile);
      expect(isFile).toHaveBeenCalledTimes(MAX_CREATED_WHILE_LISTING);
      deliver([]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(index.size).toBe(1 + MAX_CREATED_WHILE_LISTING);
      expect(index.hiddenIncomplete).toBe(true);
    });

    it(`500,000 delete events while ${String(MAX_CREATED_WHILE_LISTING)} hidden files are pending: one lookup each, a pending folder still drops what is below it (security review 1, R5)`, async () => {
      let deliver: (paths: string[]) => void = () => undefined;
      const fake = fakeHost({
        files: ['src/a.ts'],
        listHidden: () =>
          new Promise((resolve) => {
            deliver = resolve;
          }),
      });
      const index = new MentionIndex(fake.host, MAX_INDEX_FILES, INDEX_LIST_TIMEOUT_MS, {
        hiddenListTimeoutMs: 20,
      });
      await search(index, '');
      const yes = () => Promise.resolve(true);
      for (let n = 0; n < MAX_CREATED_WHILE_LISTING - 1; n++) {
        await index.created(at(`.c/deep/er/f${String(n)}`), yes);
      }
      await index.created(at('.d/keep'), yes);
      const started = performance.now();
      for (let n = 0; n < 500_000; n++) index.deleted(at(`other/g${String(n)}`));
      expect(performance.now() - started).toBeLessThan(2000);
      // The folder of 999 pending files goes with them; the other one stays.
      index.deleted(at('.c'));
      deliver([]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(index.size).toBe(2);
      expect(labels(await search(index, 'keep'))).toEqual(['.d/keep']);
    });
  });

  describe('200,000 files: the cap, then the finder of OpenCode', () => {
    const big = files(200_000, (index) => `pkg${String(index % 100)}/f${String(index)}.ts`);

    it('holds 50,000 files and asks the finder for a query; the finder is filtered like the index', async () => {
      const fake = fakeHost({
        files: big,
        ignored: new Set([at('pkg1/ignored.ts'), at('.env')]),
        excluded: (relative) => relative.startsWith('build'),
        outside: new Set([at('link/out.ts')]),
        find: () => [
          { path: at('pkg7/f199999.ts'), kind: 'file' },
          { path: at('pkg7'), kind: 'folder' },
          { path: at('.env'), kind: 'file' },
          { path: at('.git/config'), kind: 'file' },
          { path: at('pkg7/.git/HEAD'), kind: 'file' },
          { path: at('.hidden/x.ts'), kind: 'file' },
          { path: at('build/out.js'), kind: 'file' },
          { path: at('pkg1/ignored.ts'), kind: 'file' },
          { path: at('link/out.ts'), kind: 'file' },
          { path: '/elsewhere/x.ts', kind: 'file' },
        ],
      });
      const index = new MentionIndex(fake.host);
      const found = await search(index, 'f199999');
      expect(fake.listed).toEqual([MAX_INDEX_FILES + 1]);
      // No room left for hidden files: they are not listed (#220).
      expect(fake.listedHidden).toEqual([]);
      expect(index.size).toBe(MAX_INDEX_FILES);
      expect(index.incomplete).toBe(true);
      expect(fake.found).toEqual([{ query: 'f199999', limit: 200 }]);
      // In the finder's order; a hidden file Git does not ignore too (#220), never `.git`.
      expect(found).toEqual([
        { kind: 'file', path: at('pkg7/f199999.ts'), label: 'pkg7/f199999.ts' },
        { kind: 'folder', path: at('pkg7'), label: 'pkg7/' },
        { kind: 'file', path: at('.hidden/x.ts'), label: '.hidden/x.ts' },
      ]);
      expect(fake.ignoredAsked.flat().filter((path) => path.includes('.git'))).toEqual([]);
    });

    it('an empty query, or no OpenCode, is answered from the 50,000 the index holds', async () => {
      const fake = fakeHost({ files: big, find: () => undefined });
      const index = new MentionIndex(fake.host);
      expect(await search(index, '')).toHaveLength(MAX_MENTION_RESULTS);
      expect(fake.found).toEqual([]);
      const found = await search(index, 'f42.ts');
      expect(fake.found).toHaveLength(1);
      expect(labels(found)[0]).toBe('pkg42/f42.ts');
    });

    it('a query of 256 characters goes to the finder as it is; a longer one is cut', async () => {
      const fake = fakeHost({ files: big, find: () => [] });
      const index = new MentionIndex(fake.host);
      const query = 'q'.repeat(MAX_MENTION_QUERY_LENGTH);
      expect(await search(index, query)).toEqual([]);
      expect(await search(index, `${query}more`)).toEqual([]);
      expect(fake.found.map((each) => each.query.length)).toEqual([256, 256]);
    });
  });

  describe('the watcher', () => {
    it('a file that comes is added with its folders; a folder that goes takes its files', async () => {
      const index = new MentionIndex(fakeHost({ files: ['a.ts'] }).host);
      await search(index, '');
      await index.created(at('src/ui/b.ts'), () => Promise.resolve(true));
      expect(labels(await search(index, 'b'))).toContain('src/ui/b.ts');
      index.deleted(at('src'));
      expect(labels(await search(index, ''))).toEqual(['a.ts']);
    });

    it('a path in .git or an excluded one is not looked at; a folder that comes is no file', async () => {
      const index = new MentionIndex(
        fakeHost({ files: ['a.ts'], excluded: (relative) => relative.startsWith('out') }).host,
      );
      await search(index, '');
      const isFile = vi.fn(() => Promise.resolve(true));
      await index.created(at('.git/objects/x'), isFile);
      await index.created(at('out/x.js'), isFile);
      expect(isFile).not.toHaveBeenCalled();
      await index.created(at('dir'), () => Promise.resolve(false));
      expect(index.size).toBe(1);
    });

    it('a file past the cap makes the index incomplete', async () => {
      const index = new MentionIndex(fakeHost({ files: ['a.ts', 'b.ts'] }).host, 2);
      await search(index, '');
      expect(index.incomplete).toBe(false);
      await index.created(at('c.ts'), () => Promise.resolve(true));
      expect(index.incomplete).toBe(true);
      expect(index.size).toBe(2);
    });

    it('20,000 deletes of known files and unknown paths stay fast; only a known folder is scanned', async () => {
      const index = new MentionIndex(
        fakeHost({ files: files(MAX_INDEX_FILES, (n) => `d${String(n % 50)}/f${String(n)}.ts`) })
          .host,
      );
      await search(index, '');
      expect(index.size).toBe(MAX_INDEX_FILES);
      const started = performance.now();
      for (let n = 0; n < 10_000; n++) index.deleted(at(`d${String(n % 50)}/f${String(n)}.ts`));
      for (let n = 0; n < 10_000; n++) index.deleted(at(`gone/x${String(n)}.ts`));
      expect(performance.now() - started).toBeLessThan(2000);
      expect(index.size).toBe(MAX_INDEX_FILES - 10_000);
      // A folder of the index takes its files; its folder entry goes with its last file.
      index.deleted(at('d7'));
      expect(index.size).toBe(MAX_INDEX_FILES - 10_000 - 800);
      expect(labels(await search(index, 'd7/'))).not.toContain('d7/');
      // 0 and 1: a delete of nothing changes nothing, one file goes alone.
      index.deleted(at('d7'));
      index.deleted(at('d8/f10008.ts'));
      expect(index.size).toBe(MAX_INDEX_FILES - 10_000 - 801);
    });

    it('a folder entry stays while a file is below it, and goes with the last one', async () => {
      const index = new MentionIndex(fakeHost({ files: ['src/a/x.ts', 'src/b.ts'] }).host);
      await search(index, '');
      index.deleted(at('src/a/x.ts'));
      expect(labels(await search(index, ''))).toEqual(['src/', 'src/b.ts']);
      index.deleted(at('src/b.ts'));
      expect(await search(index, '')).toEqual([]);
    });

    it('a reset builds the index again on the next query', async () => {
      const options: FakeOptions = { files: ['a.ts'] };
      const fake = fakeHost(options);
      const index = new MentionIndex(fake.host);
      await search(index, '');
      options.files = ['b.ts'];
      index.reset();
      expect(labels(await search(index, ''))).toEqual(['b.ts']);
      expect(fake.listed).toHaveLength(2);
    });
  });

  it('an aborted search answers nothing', async () => {
    const index = new MentionIndex(fakeHost({ files: ['a.ts'] }).host);
    const abort = new AbortController();
    abort.abort();
    expect(await index.search('a', abort.signal)).toEqual([]);
  });

  it('a search aborted on its way asks neither Git nor the resolver after the abort', async () => {
    const abort = new AbortController();
    const fake = fakeHost({ files: ['a.ts'] });
    // Aborted while it ranks: no Git, no resolver.
    const host: MentionHost = {
      ...fake.host,
      subagents: () => {
        abort.abort();
        return [];
      },
    };
    expect(await new MentionIndex(host).search('a', abort.signal)).toEqual([]);
    expect(fake.ignoredAsked).toEqual([]);
    expect(fake.checked).toEqual([]);
    // Aborted while the resolver checks: no Git (it is asked after the resolver, about targets).
    const second = new AbortController();
    const asked = fakeHost({ files: ['a.ts'] });
    const late: MentionHost = {
      ...asked.host,
      checker: () => {
        const check = asked.host.checker();
        return (path, kind) => {
          second.abort();
          return check(path, kind);
        };
      },
    };
    expect(await new MentionIndex(late).search('a', second.signal)).toEqual([]);
    expect(asked.checked).toHaveLength(1);
    expect(asked.ignoredAsked).toEqual([]);
    // Aborted while Git answers: nothing is offered.
    const third = new AbortController();
    const ignoring = fakeHost({ files: ['a.ts'] });
    const slow: MentionHost = {
      ...ignoring.host,
      ignored: (paths) => {
        third.abort();
        return ignoring.host.ignored(paths);
      },
    };
    expect(await new MentionIndex(slow).search('a', third.signal)).toEqual([]);
    expect(ignoring.ignoredAsked).toHaveLength(1);
  });

  it('a listing that hangs ends the wait: the finder answers meanwhile, the late listing fills the index', async () => {
    let deliver: (paths: string[]) => void = () => undefined;
    const fake = fakeHost({
      list: () =>
        new Promise((resolve) => {
          deliver = resolve;
        }),
      find: () => [{ path: at('src/found.ts'), kind: 'file' }],
    });
    const index = new MentionIndex(fake.host, MAX_INDEX_FILES, 20);
    // An empty query: nothing yet, but an answer (Enter is not blocked for ever).
    expect(await search(index, '')).toEqual([]);
    expect(index.incomplete).toBe(true);
    expect(labels(await search(index, 'found'))).toEqual(['src/found.ts']);
    deliver([at('src/a.ts')]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(index.size).toBe(1);
    expect(index.incomplete).toBe(false);
    expect(labels(await search(index, 'a.ts'))).toEqual(['src/a.ts']);
    expect(fake.listed).toHaveLength(1);
  });
});

describe('MentionSession: the newest query, and what it offered (SPEC-CHAT-09)', () => {
  const target: MentionTarget = { kind: 'file', path: '/w/a.ts', label: 'a.ts' };
  const answer = (targets: MentionTarget[]) => () => Promise.resolve(targets);

  it('answers with keys and keeps what each key offered', async () => {
    const session = new MentionSession();
    expect(await session.query(1, 'a', answer([target]))).toEqual([
      { key: '0', kind: 'file', label: 'a.ts' },
    ]);
    expect(session.offered(1, '0')).toEqual(target);
    expect(session.offered(1, '1')).toBeUndefined();
    expect(session.offered(2, '0')).toBeUndefined();
  });

  it('a query a newer one overtook gets no answer, and its search is aborted', async () => {
    const session = new MentionSession();
    let release: (targets: MentionTarget[]) => void = () => undefined;
    let aborted = false;
    const slow = session.query(
      1,
      'a',
      (_query, signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true;
          });
          release = resolve;
        }),
    );
    const fast = session.query(2, 'ab', answer([target]));
    release([target]);
    expect(await slow).toBeUndefined();
    expect(await fast).toHaveLength(1);
    expect(aborted).toBe(true);
    // An older number than the newest is not answered either.
    expect(await session.query(1, 'a', answer([target]))).toBeUndefined();
  });

  it('keeps the offers of the newest answers only', async () => {
    const session = new MentionSession();
    for (let seq = 1; seq <= MAX_KEPT_ANSWERS + 2; seq++) {
      await session.query(seq, 'a', answer([target]));
    }
    expect(session.offered(1, '0')).toBeUndefined();
    expect(session.offered(2, '0')).toBeUndefined();
    expect(session.offered(MAX_KEPT_ANSWERS + 2, '0')).toEqual(target);
  });

  it('a reset (the webview loaded again) counts from the start and forgets the offers', async () => {
    const session = new MentionSession();
    await session.query(7, 'a', answer([target]));
    session.reset();
    expect(session.offered(7, '0')).toBeUndefined();
    expect(await session.query(1, 'a', answer([target]))).toHaveLength(1);
  });

  it('a search that fails answers with no entries', async () => {
    const session = new MentionSession();
    expect(await session.query(1, 'a', () => Promise.reject(new Error('x')))).toEqual([]);
  });

  it('at most 50 entries, whatever the search gives', async () => {
    const session = new MentionSession();
    const many = Array.from({ length: 80 }, (_, index) => ({
      ...target,
      label: `${String(index)}`,
    }));
    expect(await session.query(1, '', answer(many))).toHaveLength(MAX_MENTION_RESULTS);
  });

  it('one search at a time: a flood of 1,000 queries runs at most 2 searches and answers the last', async () => {
    const session = new MentionSession();
    let searches = 0;
    let running = 0;
    let most = 0;
    const search = async (_query: string, signal: AbortSignal) => {
      searches++;
      running++;
      most = Math.max(most, running);
      // A slow search that ends early when aborted.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 50);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      running--;
      return [target];
    };
    const answers = Array.from({ length: 1000 }, (_, index) =>
      session.query(index + 1, `q${String(index)}`, search),
    );
    const answered = await Promise.all(answers);
    expect(searches).toBeLessThanOrEqual(2);
    expect(most).toBe(1);
    expect(answered.slice(0, -1).every((each) => each === undefined)).toBe(true);
    expect(answered.at(-1)).toEqual([{ key: '0', kind: 'file', label: 'a.ts' }]);
    expect(session.offered(1000, '0')).toEqual(target);
    expect(session.offered(1, '0')).toBeUndefined();
  });

  it('a waiting query gets no answer after a reset or when the chat editor closes', async () => {
    const session = new MentionSession();
    let release: () => void = () => undefined;
    const slow = () =>
      new Promise<MentionTarget[]>((resolve) => {
        release = () => resolve([target]);
      });
    const first = session.query(1, 'a', slow);
    const waiting = session.query(2, 'ab', answer([target]));
    session.dispose();
    release();
    expect(await first).toBeUndefined();
    expect(await waiting).toBeUndefined();
    // The next query after a reset runs.
    session.reset();
    expect(await session.query(1, 'a', answer([target]))).toHaveLength(1);
  });

  it('a search that never ends is given up: the newest query gets no entries, the next one runs', async () => {
    // Only a search that hangs reaches the time-out: it is longer than the listing's wait.
    expect(MENTION_SEARCH_TIMEOUT_MS).toBeGreaterThan(INDEX_LIST_TIMEOUT_MS);
    const session = new MentionSession(20);
    let aborted = 0;
    const hangs = (_query: string, signal: AbortSignal) =>
      new Promise<MentionTarget[]>(() => {
        signal.addEventListener('abort', () => {
          aborted++;
        });
      });
    // 1 search that hangs: its query gets an empty answer (Enter is not blocked for ever).
    expect(await session.query(1, 'a', hangs)).toEqual([]);
    expect(aborted).toBe(1);
    expect(await session.query(2, 'ab', answer([target]))).toHaveLength(1);
    // A query that waits behind one that hangs runs once that is given up; the overtaken gets none.
    const first = session.query(3, 'a', hangs);
    const second = session.query(4, 'ab', answer([target]));
    expect(await first).toBeUndefined();
    expect(await second).toHaveLength(1);
    // 30 in a row that hang: each is given up, the session still answers.
    for (let seq = 5; seq < 35; seq++) expect(await session.query(seq, 'a', hangs)).toEqual([]);
    expect(await session.query(35, 'a', answer([target]))).toHaveLength(1);
  });
});
