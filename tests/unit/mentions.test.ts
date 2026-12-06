// SPEC-CHAT-09, FR-CTX-02, FR-SUB-06 (#169): the @-mentions on the host, with a fake host. What the
// popup offers for 0, 1, 50 and very many matches, a workspace of 200,000 files (the index's cap,
// then OpenCode's finder), queries of 256 characters and more, ignored, hidden and excluded files,
// a path behind a link out of the workspace, 30 subagents, and the newest query only.
import { describe, expect, it, vi } from 'vitest';
import {
  fuzzyScore,
  globMatcher,
  isHiddenPath,
  MAX_INDEX_FILES,
  MAX_KEPT_ANSWERS,
  type MentionAgent,
  type MentionHost,
  MentionIndex,
  MentionSession,
  type MentionTarget,
  MIN_GROUP_RESULTS,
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
  ignored?: Set<string> | 'fails';
  /** Paths the resolver refuses (a link out of the workspace). */
  outside?: Set<string>;
  /** The finder's answer: relative paths (folders end with `/`); undefined: not connected. */
  find?: (query: string, limit: number) => { path: string; kind: 'file' | 'folder' }[] | undefined;
  folders?: { name: string; path: string }[];
}

function fakeHost(options: FakeOptions = {}) {
  const ignoredAsked: string[][] = [];
  const found: { query: string; limit: number }[] = [];
  const checked: string[] = [];
  const listed: number[] = [];
  const host: MentionHost = {
    folders: () => options.folders ?? [{ name: 'w', path: ROOT }],
    list: (max) => {
      listed.push(max);
      return Promise.resolve((options.files ?? []).slice(0, max).map(at));
    },
    excluded: (relative) => options.excluded?.(relative) ?? false,
    ignored: (paths) => {
      ignoredAsked.push([...paths]);
      if (options.ignored === 'fails') return Promise.reject(new Error('no git'));
      const ignored = options.ignored ?? new Set();
      return Promise.resolve(new Set(paths.filter((path) => ignored.has(path))));
    },
    checker: () => (path) => {
      checked.push(path);
      return Promise.resolve(options.outside?.has(path) === true ? undefined : path);
    },
    find: (query, limit) => {
      found.push({ query, limit });
      return Promise.resolve(options.find?.(query, limit));
    },
    subagents: () => options.agents ?? [],
  };
  return { host, ignoredAsked, found, checked, listed };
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

    it('without an answer of Git nothing counts as ignored, and it is asked again', async () => {
      const fake = fakeHost({ files: ['a.txt'], ignored: 'fails' });
      const index = new MentionIndex(fake.host);
      expect(labels(await search(index, 'a'))).toEqual(['a.txt']);
      await search(index, 'a');
      expect(fake.ignoredAsked).toHaveLength(2);
    });

    it('a hidden or excluded file of the list is never offered', async () => {
      const index = new MentionIndex(
        fakeHost({
          files: ['.env', '.hidden/a.ts', 'node_modules/x/a.ts', 'src/a.ts'],
          excluded: (relative) => relative.startsWith('node_modules'),
        }).host,
      );
      expect(labels(await search(index, 'a'))).toEqual(['src/a.ts']);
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
      // Only what is offered is checked, and a refused one makes room for one more.
      expect(fake.checked.length).toBeLessThanOrEqual(MAX_MENTION_RESULTS + 2);
    });
  });

  describe('200,000 files: the cap, then the finder of OpenCode', () => {
    const big = files(200_000, (index) => `pkg${String(index % 100)}/f${String(index)}.ts`);

    it('holds 50,000 files and asks the finder for a query; the finder is filtered like the index', async () => {
      const fake = fakeHost({
        files: big,
        ignored: new Set([at('pkg1/ignored.ts')]),
        excluded: (relative) => relative.startsWith('build'),
        outside: new Set([at('link/out.ts')]),
        find: () => [
          { path: at('pkg7/f199999.ts'), kind: 'file' },
          { path: at('pkg7'), kind: 'folder' },
          { path: at('.env'), kind: 'file' },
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
      expect(index.size).toBe(MAX_INDEX_FILES);
      expect(index.incomplete).toBe(true);
      expect(fake.found).toEqual([{ query: 'f199999', limit: 200 }]);
      expect(found).toEqual([
        { kind: 'file', path: at('pkg7/f199999.ts'), label: 'pkg7/f199999.ts' },
        { kind: 'folder', path: at('pkg7'), label: 'pkg7/' },
      ]);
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

    it('a hidden or excluded path is not looked at; a folder that comes is no file', async () => {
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
});
