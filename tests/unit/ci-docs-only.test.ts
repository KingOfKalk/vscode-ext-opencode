// The docs-only decision of the `changes` job (scripts/ci-docs-only.mjs, issue #397), and the guard
// on the allow-list .github/ci-docs-only.txt: nothing on it may be read by a test, a script, the
// build or the .vsix, or a pull request that changes it would skip the checks that read it.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  compileList,
  decide,
  decideFiles,
  isDocsOnlyPath,
  LIST_PATH,
  main,
  outputLine,
  parseArgs,
  parseList,
  patternToRegExp,
  renderSummary,
  splitNul,
} from '../../scripts/ci-docs-only.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = join(ROOT, 'scripts', 'ci-docs-only.mjs');
const LIST = 'docs/specs/**\ndocs/prd/**\nAGENTS.md\nCONTRIBUTING.md\n';
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

/** A stand-in for `git`: the list text for `show`, the NUL-joined files for `diff`. */
function fakeGit(listText: string | Error, files: string[] | Error) {
  const calls: string[][] = [];
  const git = (args: string[]): string => {
    calls.push(args);
    const answer = args[0] === 'show' ? listText : files;
    if (answer instanceof Error) throw answer;
    return typeof answer === 'string' ? answer : answer.map((file) => `${file}\0`).join('');
  };
  return { git, calls };
}

function matches(pattern: string, path: string): boolean {
  return patternToRegExp(pattern).test(path);
}

describe('parseList', () => {
  it('is empty for an empty text, blank lines and comments only', () => {
    expect(parseList('')).toEqual([]);
    expect(parseList('\n\n   \n# a comment\n  # indented comment\n')).toEqual([]);
  });

  it('reads one pattern, trimmed, with Windows line ends', () => {
    expect(parseList('  AGENTS.md  \r\n')).toEqual(['AGENTS.md']);
  });

  it('reads many patterns in order, between comments', () => {
    expect(parseList('# head\ndocs/specs/**\n\n# middle\ndocs/prd/**\nAGENTS.md')).toEqual([
      'docs/specs/**',
      'docs/prd/**',
      'AGENTS.md',
    ]);
  });

  it('reads 30 patterns and a very long one', () => {
    const many = Array.from({ length: 30 }, (_, i) => `docs/n${String(i)}/**`);
    expect(parseList(many.join('\n'))).toEqual(many);
    const long = `docs/${'x'.repeat(10_000)}.md`;
    expect(parseList(long)).toEqual([long]);
  });
});

describe('patternToRegExp', () => {
  it('`dir/**` matches every file below the folder, at any depth, and nothing else', () => {
    expect(matches('docs/specs/**', 'docs/specs/overview.md')).toBe(true);
    expect(matches('docs/specs/**', 'docs/specs/adr/0001-x.md')).toBe(true);
    expect(matches('docs/specs/**', 'docs/specs')).toBe(false);
    expect(matches('docs/specs/**', 'docs/specsx/a.md')).toBe(false);
    expect(matches('docs/specs/**', 'src/docs/specs/a.md')).toBe(false);
    expect(matches('docs/specs/**', 'docs/user-guide.md')).toBe(false);
  });

  it('a literal pattern matches that path only: a root file is not one in a folder', () => {
    expect(matches('AGENTS.md', 'AGENTS.md')).toBe(true);
    expect(matches('AGENTS.md', 'docs/AGENTS.md')).toBe(false);
    expect(matches('AGENTS.md', 'AGENTSxmd')).toBe(false);
    expect(matches('AGENTS.md', 'AGENTS.md.bak')).toBe(false);
  });

  it('`*` matches within one name, never across `/`', () => {
    expect(matches('docs/*.md', 'docs/a.md')).toBe(true);
    expect(matches('docs/*.md', 'docs/.md')).toBe(true);
    expect(matches('docs/*.md', 'docs/a/b.md')).toBe(false);
    expect(matches('docs/a*z.md', 'docs/abcz.md')).toBe(true);
  });

  it('`**` at the front or in the middle matches zero or more folders', () => {
    expect(matches('**/notes.md', 'notes.md')).toBe(true);
    expect(matches('**/notes.md', 'a/b/c/notes.md')).toBe(true);
    expect(matches('docs/**/x.md', 'docs/x.md')).toBe(true);
    expect(matches('docs/**/x.md', 'docs/a/b/x.md')).toBe(true);
    expect(matches('docs/**/x.md', 'docsx.md')).toBe(false);
  });

  it('matches paths with spaces, line breaks and regular expression characters literally', () => {
    expect(matches('docs/specs/**', 'docs/specs/my file (1).md')).toBe(true);
    expect(matches('my notes.md', 'my notes.md')).toBe(true);
    expect(matches('docs/specs/**', 'docs/specs/a\nb.md')).toBe(true);
    expect(matches('a+b.md', 'aab.md')).toBe(false);
    expect(matches('a$.md', 'a$.md')).toBe(true);
  });

  it('matches a path of 10,000 characters', () => {
    expect(
      matches('docs/specs/**', `docs/specs/${'d/'.repeat(4_000)}${'x'.repeat(2_000)}.md`),
    ).toBe(true);
  });

  it.each([
    'docs/?.md',
    'docs/[ab].md',
    'docs/{a,b}.md',
    '!docs/a.md',
    'docs\\a.md',
    '/AGENTS.md',
    'docs/specs/',
    'docs//a.md',
    '../AGENTS.md',
    './AGENTS.md',
    'docs/a**',
    '**b/c',
  ])('rejects %j', (pattern) => {
    expect(() => patternToRegExp(pattern)).toThrow();
  });
});

describe('isDocsOnlyPath', () => {
  it('never lets .github/ or scripts/ through, even with `**` on the list', () => {
    const all = compileList(['**']);
    expect(isDocsOnlyPath('docs/specs/a.md', all)).toBe(true);
    expect(isDocsOnlyPath(LIST_PATH, all)).toBe(false);
    expect(isDocsOnlyPath('.github/workflows/ci.yml', all)).toBe(false);
    expect(isDocsOnlyPath('scripts/ci-docs-only.mjs', all)).toBe(false);
    expect(isDocsOnlyPath('scripts/ci-summary.mjs', all)).toBe(false);
  });
});

describe('splitNul', () => {
  it('splits NUL-terminated paths and keeps spaces', () => {
    expect(splitNul('')).toEqual([]);
    expect(splitNul('a b.md\0')).toEqual(['a b.md']);
    expect(splitNul('a\0b\0c\0')).toEqual(['a', 'b', 'c']);
  });
});

describe('decideFiles', () => {
  it('an empty list is always a full run', () => {
    expect(decideFiles(['docs/specs/a.md'], '')).toMatchObject({
      docsOnly: false,
      reason: 'the allow-list is empty',
    });
    expect(decideFiles(['docs/specs/a.md'], '# only a comment\n\n')).toMatchObject({
      docsOnly: false,
    });
  });

  it('0 changed files is a full run', () => {
    expect(decideFiles([], LIST)).toMatchObject({ docsOnly: false, reason: 'no changed files' });
  });

  it('1 changed file on the list is docs-only', () => {
    expect(decideFiles(['docs/specs/overview.md'], LIST)).toEqual({
      docsOnly: true,
      reason: '1 changed file, on the allow-list',
      files: ['docs/specs/overview.md'],
      outside: [],
    });
  });

  it('many changed files, all on the list, at the root and in folders, are docs-only', () => {
    const files = ['AGENTS.md', 'CONTRIBUTING.md', 'docs/prd/prd.md', 'docs/specs/adr/a b.md'];
    expect(decideFiles(files, LIST)).toMatchObject({
      docsOnly: true,
      reason: '4 changed files, all on the allow-list',
    });
  });

  it('one file off the list makes it a full run and is named', () => {
    const decision = decideFiles(['docs/specs/a.md', 'README.md', 'AGENTS.md'], LIST);
    expect(decision).toMatchObject({
      docsOnly: false,
      reason: '1 of 3 changed files is not on the allow-list',
      outside: ['README.md'],
    });
  });

  it('a rename out of a listed folder (old and new path) is a full run', () => {
    expect(decideFiles(['docs/specs/moved.md', 'src/moved.md'], LIST)).toMatchObject({
      docsOnly: false,
      outside: ['src/moved.md'],
    });
  });

  it('a root file that is not on the list is a full run', () => {
    expect(decideFiles(['package.json'], LIST)).toMatchObject({ docsOnly: false });
    expect(decideFiles(['docs/AGENTS.md'], LIST)).toMatchObject({ docsOnly: false });
  });

  it('1000 changed files on the list are docs-only; one more off the list is not', () => {
    const files = Array.from({ length: 1000 }, (_, i) => `docs/specs/f${String(i)}.md`);
    expect(decideFiles(files, LIST)).toMatchObject({
      docsOnly: true,
      reason: '1000 changed files, all on the allow-list',
    });
    expect(decideFiles([...files, 'src/x.ts'], LIST)).toMatchObject({
      docsOnly: false,
      reason: '1 of 1001 changed files is not on the allow-list',
      outside: ['src/x.ts'],
    });
    const off = Array.from({ length: 1000 }, (_, i) => `src/f${String(i)}.ts`);
    expect(decideFiles(off, LIST)).toMatchObject({
      reason: '1000 of 1000 changed files are not on the allow-list',
    });
  });

  it('30 patterns: a file matching the last one is docs-only', () => {
    const list = Array.from({ length: 30 }, (_, i) => `docs/n${String(i)}/**`).join('\n');
    expect(decideFiles(['docs/n29/a.md'], list)).toMatchObject({ docsOnly: true });
    expect(decideFiles(['docs/n30/a.md'], list)).toMatchObject({ docsOnly: false });
  });

  it('throws on an unsupported pattern', () => {
    expect(() => decideFiles(['docs/a.md'], 'docs/?.md')).toThrow();
  });
});

describe('decide', () => {
  it('a push to main is a full run, without asking git', () => {
    const { git, calls } = fakeGit(LIST, ['docs/specs/a.md']);
    expect(decide({ event: 'push', base: BASE, head: HEAD, git })).toMatchObject({
      docsOnly: false,
      reason: 'not a pull request (event push)',
    });
    expect(calls).toEqual([]);
  });

  it('only a pull request into main can be docs-only; another or no base branch is a full run', () => {
    const { git, calls } = fakeGit(LIST, ['docs/specs/a.md']);
    const into = (baseRef?: string) =>
      decide({ event: 'pull_request', baseRef, base: BASE, head: HEAD, git });
    expect(into('main')).toMatchObject({ docsOnly: true });
    expect(calls).toHaveLength(2);
    calls.length = 0;
    for (const other of ['feat/1-x', 'Main', 'main ', 'release/main', 'x'.repeat(1000)]) {
      expect(into(other)).toMatchObject({
        docsOnly: false,
        reason: 'the base branch is not main',
      });
    }
    expect(into('')).toMatchObject({ docsOnly: false, reason: 'no base branch' });
    expect(into(undefined)).toMatchObject({ docsOnly: false, reason: 'no base branch' });
    expect(calls).toEqual([]);
  });

  it('names no event that is not a plain event name', () => {
    const { git } = fakeGit(LIST, []);
    expect(decide({ event: 'x\ndocs_only=true', git }).reason).toBe(
      'not a pull request (event unknown)',
    );
    expect(decide({ event: '', git }).reason).toBe('not a pull request (event unknown)');
  });

  it('a missing or malformed base or head is a full run', () => {
    const { git, calls } = fakeGit(LIST, ['docs/specs/a.md']);
    for (const [base, head] of [
      ['', HEAD],
      [BASE, ''],
      ['main', HEAD],
      [BASE, `${HEAD} --output=x`],
    ]) {
      expect(decide({ event: 'pull_request', baseRef: 'main', base, head, git })).toMatchObject({
        docsOnly: false,
        reason: 'no base or head commit',
      });
    }
    expect(calls).toEqual([]);
  });

  it('reads the list from the base commit and diffs base...head with renames as two paths', () => {
    const { git, calls } = fakeGit(LIST, ['docs/specs/overview.md']);
    expect(
      decide({ event: 'pull_request', baseRef: 'main', base: BASE, head: HEAD, git }),
    ).toMatchObject({
      docsOnly: true,
    });
    expect(calls).toEqual([
      ['show', `${BASE}:.github/ci-docs-only.txt`],
      ['diff', '--name-only', '--no-renames', '-z', `${BASE}...${HEAD}`, '--'],
    ]);
  });

  it('accepts SHA-256 commit IDs', () => {
    const { git } = fakeGit(LIST, ['AGENTS.md']);
    expect(
      decide({
        event: 'pull_request',
        baseRef: 'main',
        base: 'c'.repeat(64),
        head: 'd'.repeat(64),
        git,
      }).docsOnly,
    ).toBe(true);
  });

  it('no list on the base commit is a full run', () => {
    const { git } = fakeGit(new Error('fatal: path does not exist'), ['docs/specs/a.md']);
    expect(
      decide({ event: 'pull_request', baseRef: 'main', base: BASE, head: HEAD, git }),
    ).toMatchObject({
      docsOnly: false,
      reason: 'no allow-list on the base commit',
    });
  });

  it('a failed diff is a full run', () => {
    const { git } = fakeGit(LIST, new Error('fatal: bad revision'));
    expect(
      decide({ event: 'pull_request', baseRef: 'main', base: BASE, head: HEAD, git }),
    ).toMatchObject({
      docsOnly: false,
      reason: 'git diff failed',
    });
  });

  it('an unsupported pattern on the base list is a full run', () => {
    const { git } = fakeGit('docs/[a].md\n', ['docs/a.md']);
    expect(
      decide({ event: 'pull_request', baseRef: 'main', base: BASE, head: HEAD, git }),
    ).toMatchObject({
      docsOnly: false,
      reason: 'the allow-list of the base commit has an unsupported pattern',
    });
  });

  it('an empty list and no changed files are full runs', () => {
    expect(
      decide({
        event: 'pull_request',
        baseRef: 'main',
        base: BASE,
        head: HEAD,
        git: fakeGit('', ['AGENTS.md']).git,
      }).reason,
    ).toBe('the allow-list is empty');
    expect(
      decide({
        event: 'pull_request',
        baseRef: 'main',
        base: BASE,
        head: HEAD,
        git: fakeGit(LIST, []).git,
      }).reason,
    ).toBe('no changed files');
  });
});

describe('outputLine', () => {
  it('keeps one line: a line break cannot add a second output', () => {
    expect(outputLine('a\ndocs_only=true\r\n')).toBe('a docs_only=true  ');
    expect(outputLine('x'.repeat(1000))).toHaveLength(200);
  });
});

describe('renderSummary', () => {
  it('names the kind of run, the reason and the files off the list in a code block', () => {
    const out = renderSummary(decideFiles(['README.md', 'docs/specs/a.md'], LIST));
    expect(out).toContain('**Full run**: 1 of 2 changed files is not on the allow-list');
    expect(out).toContain('Not on the allow-list:\n\n```text\nREADME.md\n```');
  });

  it('lists the changed files of a docs-only run, at most 20, with control characters shown', () => {
    const files = Array.from({ length: 25 }, (_, i) => `docs/specs/f${String(i)}.md`);
    files[0] = 'docs/specs/a\nb ```.md';
    const out = renderSummary(decideFiles(files, LIST));
    expect(out).toContain('**Docs-only run**');
    expect(out).toContain('Changed files (the first 20):');
    expect(out).toContain('docs/specs/a?b ```.md');
    expect(out).toContain('````text');
    expect(out).not.toContain('f20.md');
  });

  it('a full run without files names only the reason', () => {
    const out = renderSummary(decide({ event: 'push', git: fakeGit(LIST, []).git }));
    expect(out).toContain('**Full run**: not a pull request (event push)');
    expect(out).not.toContain('```');
  });
});

describe('parseArgs', () => {
  it('reads the three options and rejects anything else', () => {
    expect(Object.fromEntries(parseArgs(['--event', 'push']))).toEqual({ event: 'push' });
    expect(() => parseArgs(['--event'])).toThrow(/usage/);
    expect(() => parseArgs(['--list', 'x'])).toThrow(/usage/);
  });
});

describe('main', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ci-docs-only-'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('writes the two outputs and the summary', () => {
    const env = { GITHUB_OUTPUT: join(dir, 'out'), GITHUB_STEP_SUMMARY: join(dir, 'summary') };
    const { git } = fakeGit(LIST, ['docs/specs/overview.md']);
    main(['--event', 'pull_request', '--base-ref', 'main', '--base', BASE, '--head', HEAD], {
      git,
      env,
    });
    expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toBe(
      'docs_only=true\nreason=1 changed file, on the allow-list\n',
    );
    expect(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8')).toContain('docs/specs/overview.md');
  });

  it('bad usage is a full run', () => {
    const env = { GITHUB_OUTPUT: join(dir, 'out') };
    main(['--base'], { git: fakeGit(LIST, []).git, env });
    expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toBe('docs_only=false\nreason=bad usage\n');
  });
});

let hasGit = true;
try {
  execFileSync('git', ['--version'], { stdio: 'ignore' });
} catch {
  hasGit = false;
}

// The script as the job runs it, in a real repository: skipped where there is no git (the CI
// runner has it).
describe.skipIf(!hasGit && !process.env.CI)('the script in a real repository', () => {
  let repo: string;

  function git(...args: string[]): string {
    return execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
      {
        cwd: repo,
        encoding: 'utf8',
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      },
    ).trim();
  }

  function write(path: string, text: string): void {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }

  function run(event: string, base: string, head: string, baseRef = 'main'): string {
    const out = join(repo, '..', `out-${String(Math.random()).slice(2)}`);
    const result = spawnSync(
      process.execPath,
      [SCRIPT, '--event', event, '--base-ref', baseRef, '--base', base, '--head', head],
      { cwd: repo, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: out } },
    );
    expect(result.status).toBe(0);
    return readFileSync(out, 'utf8');
  }

  beforeEach(() => {
    repo = join(mkdtempSync(join(tmpdir(), 'ci-docs-only-git-')), 'repo');
    mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    write(LIST_PATH, LIST);
    write('docs/specs/x.md', 'x\n');
    write('src/a.ts', 'a\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
  });

  afterEach(() => {
    rmSync(dirname(repo), { recursive: true, force: true });
  });

  it('a change to a spec with a space in its name is docs-only', () => {
    const base = git('rev-parse', 'HEAD');
    write('docs/specs/a b.md', 'new\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'docs');
    expect(run('pull_request', base, git('rev-parse', 'HEAD'))).toBe(
      'docs_only=true\nreason=1 changed file, on the allow-list\n',
    );
  });

  it('a rename out of a listed folder is a full run', () => {
    const base = git('rev-parse', 'HEAD');
    git('mv', 'docs/specs/x.md', 'src/x.md');
    git('commit', '-q', '-m', 'move');
    expect(run('pull_request', base, git('rev-parse', 'HEAD'))).toBe(
      'docs_only=false\nreason=1 of 2 changed files is not on the allow-list\n',
    );
  });

  it('only the changes of the pull request count, not those on main since it branched', () => {
    const fork = git('rev-parse', 'HEAD');
    git('checkout', '-q', '-b', 'pr');
    write('AGENTS.md', 'agents\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'docs');
    const head = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
    write('src/a.ts', 'changed on main\n');
    git('commit', '-q', '-am', 'code on main');
    expect(fork).not.toBe(git('rev-parse', 'HEAD'));
    expect(run('pull_request', git('rev-parse', 'HEAD'), head)).toBe(
      'docs_only=true\nreason=1 changed file, on the allow-list\n',
    );
  });

  it('the list of the base counts, not the one the pull request brings', () => {
    const base = git('rev-parse', 'HEAD');
    write(LIST_PATH, `${LIST}src/**\n`);
    write('src/a.ts', 'b\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'widen');
    expect(run('pull_request', base, git('rev-parse', 'HEAD'))).toContain('docs_only=false\n');
  });

  it('a base without the list is a full run', () => {
    git('rm', '-q', LIST_PATH);
    git('commit', '-q', '-m', 'no list');
    const base = git('rev-parse', 'HEAD');
    write('docs/specs/y.md', 'y\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'docs');
    expect(run('pull_request', base, git('rev-parse', 'HEAD'))).toBe(
      'docs_only=false\nreason=no allow-list on the base commit\n',
    );
  });

  it('a push is a full run', () => {
    const head = git('rev-parse', 'HEAD');
    expect(run('push', head, head)).toBe(
      'docs_only=false\nreason=not a pull request (event push)\n',
    );
  });

  it('a docs-only change into another branch, or with no base branch, is a full run', () => {
    const base = git('rev-parse', 'HEAD');
    write('docs/specs/z.md', 'z\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'docs');
    const head = git('rev-parse', 'HEAD');
    expect(run('pull_request', base, head, 'feat/1-x')).toBe(
      'docs_only=false\nreason=the base branch is not main\n',
    );
    expect(run('pull_request', base, head, '')).toBe('docs_only=false\nreason=no base branch\n');
    expect(run('pull_request', base, head)).toContain('docs_only=true\n');
  });
});

// The gate `CI` must need every other job of ci.yml: a job left out could fail without blocking
// a merge once the ruleset requires only `CI`. The jobs of `NOT_REQUIRED` are left out on purpose:
// new checks that must run green three times first (issues #433, #455); the list is where the
// owner makes them required, by moving a job from it to `needs` of `ci`. A small reader of the
// parts of the file it needs (the job IDs under `jobs:`, the `needs:` list of a job, the text of
// a job), with a clear failure if the layout changes.
describe('the gate job of ci.yml', () => {
  const text = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  /**
   * Not required yet. Empty since #455 put Windows and macOS into the gate; a further system's
   * `Smoke (…)` and `Integration (…)` jobs go here until they have run green three times in a row.
   */
  const NOT_REQUIRED: string[] = [];
  /** The jobs of VS Code on a desktop system: their steps' anchor, and per job its runner (#455). */
  const OS_JOBS = {
    'smoke-os-steps': { 'smoke-windows': 'windows-2025', 'smoke-macos': 'macos-26' },
    'integration-os-steps': {
      'integration-windows': 'windows-2025',
      'integration-macos': 'macos-26',
    },
  };

  function jobIds(yaml: string): string[] {
    const lines = yaml.split('\n');
    const start = lines.indexOf('jobs:');
    if (start === -1) throw new Error('ci.yml: no top-level `jobs:` line');
    const ids: string[] = [];
    for (const line of lines.slice(start + 1)) {
      if (/^\S/.test(line)) break;
      const match = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
      if (match?.[1]) ids.push(match[1]);
    }
    return ids;
  }

  function needsOf(yaml: string, job: string): string[] {
    const lines = yaml.split('\n');
    const start = lines.indexOf(`  ${job}:`);
    if (start === -1) throw new Error(`ci.yml: no job \`${job}\``);
    const at = lines.findIndex((line, i) => i > start && /^ {4}needs:/.test(line));
    const end = lines.findIndex((line, i) => i > start && /^ {2}\S/.test(line));
    if (at === -1 || (end !== -1 && at > end))
      throw new Error(`ci.yml: job \`${job}\` has no needs`);
    const inline = /^ {4}needs:\s*\[(.*)\]\s*$/.exec(lines[at] ?? '');
    if (inline)
      return (inline[1] ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);
    const single = /^ {4}needs:\s*([A-Za-z0-9_-]+)\s*$/.exec(lines[at] ?? '');
    if (single?.[1]) return [single[1]];
    const ids: string[] = [];
    for (const line of lines.slice(at + 1)) {
      const item = /^ {6}- ([A-Za-z0-9_-]+)\s*$/.exec(line);
      if (!item?.[1]) break;
      ids.push(item[1]);
    }
    if (ids.length === 0) throw new Error(`ci.yml: cannot read the needs of \`${job}\``);
    return ids;
  }

  /** The lines of a job, up to the next job. */
  function jobText(yaml: string, job: string): string {
    const lines = yaml.split('\n');
    const start = lines.indexOf(`  ${job}:`);
    if (start === -1) throw new Error(`ci.yml: no job \`${job}\``);
    const end = lines.findIndex((line, i) => i > start && /^ {2}\S|^\S/.test(line));
    return lines.slice(start, end === -1 ? undefined : end).join('\n');
  }

  /** The jobs whose steps are those of `anchor`: the one that defines it, then those that reuse it. */
  function jobsWithSteps(yaml: string, anchor: string): string[] {
    return jobIds(yaml).filter((id) =>
      new RegExp(`^ {4}steps: [&*]${anchor}\\s*$`, 'm').test(jobText(yaml, id)),
    );
  }

  it('reads the jobs that share their steps: 0, 1 and n', () => {
    const steps = '      - run: x\n';
    const none = `jobs:\n  a:\n    steps:\n${steps}`;
    const one = `jobs:\n  a:\n    steps: &s\n${steps}  b:\n    steps:\n${steps}`;
    const many = `jobs:\n  a:\n    steps: &s\n${steps}  b:\n    steps: *s\n  c:\n    steps: *t\n  d:\n    steps: *s\n`;
    expect(jobsWithSteps(none, 's')).toEqual([]);
    expect(jobsWithSteps(one, 's')).toEqual(['a']);
    expect(jobsWithSteps(many, 's')).toEqual(['a', 'b', 'd']);
    expect(jobText(many, 'b')).toBe('  b:\n    steps: *s');
  });

  it('reads job IDs and the three forms of needs', () => {
    const yaml =
      'on: x\njobs:\n  a:\n    x: 1\n  b-1:\n    needs: a\n  c:\n    needs: [a, b-1]\n  d:\n    needs:\n      - a\n      - c\n    x: 1\nother: 1\n  e:\n';
    expect(jobIds(yaml)).toEqual(['a', 'b-1', 'c', 'd']);
    expect(needsOf(yaml, 'b-1')).toEqual(['a']);
    expect(needsOf(yaml, 'c')).toEqual(['a', 'b-1']);
    expect(needsOf(yaml, 'd')).toEqual(['a', 'c']);
    expect(() => needsOf(yaml, 'a')).toThrow(/has no needs/);
    expect(() => needsOf(yaml, 'zz')).toThrow(/no job/);
    expect(() => jobIds('on: x\n')).toThrow(/jobs/);
  });

  it('`ci` needs every other job but the ones not required yet, each once', () => {
    const ids = jobIds(text);
    expect(ids.length).toBeGreaterThan(10);
    expect(ids).toContain('ci');
    const needs = needsOf(text, 'ci');
    expect(new Set(needs).size).toBe(needs.length);
    expect([...needs].sort()).toEqual(
      ids.filter((id) => id !== 'ci' && !NOT_REQUIRED.includes(id)).sort(),
    );
  });

  it('every job not required yet exists, and is not behind the gate', () => {
    const ids = jobIds(text);
    const needs = needsOf(text, 'ci');
    for (const id of NOT_REQUIRED) {
      expect(ids).toContain(id);
      expect(needs).not.toContain(id);
    }
  });

  // One job per system and kind, so each system joins the gate on its own (#455). The first job of
  // a kind defines the steps, the others reuse them: a further system is one more short job.
  it('runs VS Code on Windows and macOS in one job per system, with shared steps, in the gate', () => {
    const needs = needsOf(text, 'ci');
    for (const [anchor, jobs] of Object.entries(OS_JOBS)) {
      expect(jobsWithSteps(text, anchor)).toEqual(Object.keys(jobs));
      const [first, ...rest] = Object.keys(jobs);
      expect(jobText(text, first ?? '')).toMatch(new RegExp(`^ {4}steps: &${anchor}$`, 'm'));
      for (const id of rest) expect(jobText(text, id)).toContain(`    steps: *${anchor}`);
      for (const [id, runner] of Object.entries(jobs)) {
        const job = jobText(text, id);
        const label = id.slice(id.indexOf('-') + 1);
        const kind = id.startsWith('smoke') ? 'Smoke' : 'Integration';
        expect(job).toContain(`    name: ${kind} (${label})\n`);
        expect(job).toContain(`    runs-on: ${runner}\n`);
        expect(job).toContain(`      OS_LABEL: ${label}\n`);
        expect(needsOf(text, id)).toEqual(['changes', 'build', 'vscode-versions']);
        expect(job).toMatch(/^ {4}timeout-minutes: \d+$/m);
        expect(job).not.toMatch(/-latest/);
        expect(needs).toContain(id);
      }
    }
  });

  // On a docs-only run every job but Changes, Lint and the gate is skipped, and the gate passes
  // only then (fail-closed otherwise, see its script). `E2E` runs always and passes a docs-only run
  // itself, as `Contract` does with its own condition.
  it('every job but Changes, Lint, E2E and the gate is skipped on a docs-only run', () => {
    for (const id of jobIds(text)) {
      if (['changes', 'lint', 'e2e', 'ci'].includes(id)) continue;
      expect(needsOf(text, id)).toContain('changes');
      expect(jobText(text, id)).toMatch(
        /^ {4}if: \$\{\{ (always\(\) && )?needs\.changes\.outputs\.docs_only != 'true' \}\}$/m,
      );
    }
    expect(jobText(text, 'e2e')).toContain('if [ "$RESULT" = skipped ] && [ "$DOCS_ONLY" = true ]');
    expect(jobText(text, 'ci')).toMatch(
      /if \[ "\$DOCS_ONLY" != true \] \|\| \[ "\$job" = changes \]/,
    );
  });

  // "stable" is resolved once per run (#455): during a rollout, jobs that each asked the update
  // service could test different versions.
  it('resolves the VS Code versions once, and every VS Code job takes them from there', () => {
    const resolving = jobIds(text).filter((id) =>
      jobText(text, id).includes('node scripts/vscode-version.mjs'),
    );
    expect(resolving).toEqual(['vscode-versions']);
    expect(jobText(text, 'vscode-versions')).toContain(
      'node scripts/vscode-version.mjs stable linux-x64 win32-x64 darwin-arm64',
    );
    const users = [
      'smoke',
      'integration',
      ...Object.values(OS_JOBS).flatMap((jobs) => Object.keys(jobs)),
      'uninstall',
    ];
    for (const id of users) {
      expect(needsOf(text, id)).toContain('vscode-versions');
      expect(jobText(text, id)).toContain('needs.vscode-versions.outputs');
    }
  });

  it('runs the uninstall test on Linux after Build, in the minimum and the stable VS Code (#430)', () => {
    const job = jobText(text, 'uninstall');
    expect(job).toContain('    name: Uninstall (${{ matrix.label }})\n');
    expect(job).toContain('    runs-on: ubuntu-26.04\n');
    const { engines } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      engines: { vscode: string };
    };
    // The label names the check: the version in engines.vscode, as `Smoke (<minimum>)`.
    expect(job).toContain(
      `          - label: ${engines.vscode.slice(1)}\n            vscode: min\n`,
    );
    expect(job).toContain('          - label: stable\n            vscode: stable\n');
    expect(job).toContain('npm run test:uninstall -- --vscode "$VSCODE_VERSION"');
    expect(needsOf(text, 'uninstall')).toEqual(['changes', 'build', 'vscode-versions']);
  });
});

// The guard: the committed list, against the files of this repository.

/** Every file below a folder of the repository, as a path with `/`. */
function filesBelow(folder: string): string[] {
  const absolute = join(ROOT, folder);
  return readdirSync(absolute, { recursive: true, encoding: 'utf8' })
    .map((name) => join(absolute, name))
    .filter((path) => statSync(path).isFile())
    .map((path) => relative(ROOT, path).split(sep).join('/'));
}

/** Whether a string literal names a path the list matches (or a folder of a `**` pattern). */
function refersTo(literal: string, patterns: readonly string[]): boolean {
  const path = literal.replace(/^(\.\.?\/)+/, '');
  return patterns.some((pattern) => {
    if (patternToRegExp(pattern).test(path)) return true;
    const segments = pattern.split('/');
    const wild = segments.findIndex((s) => s.includes('*'));
    if (wild <= 0) return false;
    const folder = segments.slice(0, wild).join('/');
    return path === folder || path.startsWith(`${folder}/`);
  });
}

/** The paths a source text refers to through string literals or `join('a', 'b')` segments. */
function references(text: string, patterns: readonly string[]): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g)) {
    const literal = match[2] ?? '';
    if (refersTo(literal, patterns)) found.push(literal);
  }
  for (const pattern of patterns) {
    const segments = pattern.split('/').filter((s) => !s.includes('*'));
    if (segments.length < 2) continue;
    const quoted = segments.map((s) => `['"\`]${s.replace(/[.+^${}()|[\]\\]/g, '\\$&')}['"\`]`);
    if (new RegExp(quoted.join('\\s*,\\s*')).test(text)) found.push(segments.join(', '));
  }
  return found;
}

describe('the guard of the committed allow-list', () => {
  const patterns = parseList(readFileSync(join(ROOT, LIST_PATH), 'utf8'));
  const regexps = compileList(patterns);
  const onList = (path: string) => regexps.some((regexp) => regexp.test(path));

  it('is not empty and every pattern is supported', () => {
    expect(patterns.length).toBeGreaterThan(0);
  });

  it('matches no file of the code, the tests, the scripts, CI, the build or the .vsix', () => {
    const folders = [
      'src',
      'tests',
      'scripts',
      '.github',
      'media',
      'l10n',
      'docs/ui',
      'docs/examples',
    ];
    const rootFiles = readdirSync(ROOT, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.endsWith('.md'))
      .map((entry) => entry.name);
    const files = [
      ...folders.flatMap(filesBelow),
      ...rootFiles,
      'README.md',
      'CHANGELOG.md',
      'docs/user-guide.md',
      'docs/ui-elements.md',
    ];
    expect(files.length).toBeGreaterThan(100);
    expect(files.filter(onList)).toEqual([]);
  });

  it('matches no file the .vsix ships (the `!` lines of .vscodeignore)', () => {
    const shipped = readFileSync(join(ROOT, '.vscodeignore'), 'utf8')
      .split('\n')
      .filter((line) => line.startsWith('!'))
      .map((line) => line.slice(1).trim().replaceAll('*', 'x'));
    expect(shipped).toContain('docs/user-guide.md');
    expect(shipped.filter(onList)).toEqual([]);
  });

  it('no test, script, build file, .vscodeignore or package.json refers to a path on it', () => {
    const own = new Set(['tests/unit/ci-docs-only.test.ts', 'scripts/ci-docs-only.mjs']);
    const sources = [...filesBelow('tests'), ...filesBelow('scripts')]
      .filter((path) => /\.(ts|tsx|mjs|js|cjs|json|sh|css|html)$/.test(path) && !own.has(path))
      .concat(['esbuild.mjs', 'package.json']);
    const found = sources.flatMap((path) =>
      references(readFileSync(join(ROOT, path), 'utf8'), patterns).map((ref) => `${path}: ${ref}`),
    );
    const ignored = readFileSync(join(ROOT, '.vscodeignore'), 'utf8')
      .split('\n')
      .map((line) => line.replace(/^!/, '').trim())
      .filter((line) => line !== '' && !line.startsWith('#') && refersTo(line, patterns));
    expect(found).toEqual([]);
    expect(ignored).toEqual([]);
  });

  it('the reference check finds a path, a relative path, a folder and joined segments', () => {
    const list = ['docs/specs/**', 'AGENTS.md'];
    expect(references(`read('docs/specs/overview.md')`, list)).toHaveLength(1);
    expect(references('read("../../AGENTS.md")', list)).toHaveLength(1);
    expect(references('readdir(`docs/specs/${name}`)', list)).toHaveLength(1);
    expect(references("join(ROOT, 'docs', 'specs')", list)).toHaveLength(1);
    expect(references("description: 'Create AGENTS.md'", list)).toEqual([]);
    expect(references('// see docs/specs/overview.md', list)).toEqual([]);
  });
});
