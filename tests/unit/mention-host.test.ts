// SPEC-CHAT-09 (#169, security review; #220): the VS Code glue of the @-mentions
// (chat/mentionHost.ts) with the real ignore check of the Git extension's API (contextCommands.ts
// `ignoreStatus`), the real resolver on a real file system with links, hidden files and `.git`,
// and the sanitizing of OpenCode's finder.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../../src/api/client';
import type { Json } from '../../src/api/json';
import type { ContextCandidate } from '../../src/chat/context';
import {
  addMentioned,
  type ContextCommandDeps,
  forgetIgnoreFailures,
  IGNORE_CHECK_TIMEOUT_MS,
  IGNORE_FAILURE_RETRY_MS,
  ignoreStatus,
  MAX_IGNORE_CHECKS,
} from '../../src/chat/contextCommands';
import {
  finderEntries,
  isIgnoreRulesFile,
  MAX_FINDER_PATH_LENGTH,
  MentionService,
} from '../../src/chat/mentionHost';
import { MAX_INDEX_FILES, type MentionTarget } from '../../src/chat/mentions';
import type { ContextItem } from '../../src/chat/protocol';
import { gitInitialized, gitStateListenerCount, mock, Uri } from './vscode-mock';

/** Paths whose `lstat` fails with `EACCES` (a folder above the workspace that cannot be read). */
const lstatDenied = vi.hoisted(() => new Set<string>());
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  const lstat = (...args: Parameters<typeof actual.lstat>) =>
    lstatDenied.has(String(args[0]))
      ? Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }))
      : actual.lstat(...args);
  return { ...actual, lstat };
});

const labels = (targets: readonly MentionTarget[]) =>
  targets.map((target) => (target.kind === 'agent' ? `@${target.name}` : target.label));

describe('the @-mentions on VS Code (SPEC-CHAT-09, #169)', () => {
  let root: string;
  let work: string;
  let service: MentionService;
  let finder: Json[] | undefined;
  const file = (...parts: string[]) => path.join(work, ...parts);
  const search = (query: string) => service.search(query, new AbortController().signal);

  beforeEach(() => {
    mock.reset();
    forgetIgnoreFailures();
    lstatDenied.clear();
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'oc-mentions-')));
    work = path.join(root, 'work');
    mkdirSync(path.join(work, 'src'), { recursive: true });
    mkdirSync(path.join(work, '.git'));
    writeFileSync(file('src', 'a.ts'), '');
    writeFileSync(file('ignored.txt'), '');
    writeFileSync(file('.env'), 'TOKEN=x\n');
    writeFileSync(file('.git', 'config'), '[remote]\n');
    // Links in the workspace to hidden targets (the security review's cases).
    symlinkSync(file('.env'), file('notes.txt'));
    symlinkSync(file('.git'), file('cfg'));
    mock.folders = [{ uri: { scheme: 'file', fsPath: work } }];
    // What findFiles lists: the links and their files, never the hidden paths themselves.
    mock.files = ['src/a.ts', 'ignored.txt', 'notes.txt', 'cfg/config'].map((each) =>
      Uri.file(file(each)),
    );
    finder = undefined;
    const client = {
      findFiles: () => (finder ? Promise.resolve(finder) : Promise.reject(new Error('down'))),
    } as unknown as ApiClient;
    service = new MentionService({
      client: () => client,
      directory: () => work,
      subagents: () => [],
      log: { debug: () => undefined },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    service.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  describe('ignored files: fails closed where a repository exists (finding 2, owner decision of round 3)', () => {
    it('Git finds no repository (not opened yet, `autoRepositoryDetection` off, `ignoredRepositories`): withheld while a .git is there; once Git answers, dropped and kept', async () => {
      mock.gitIgnored = new Set([file('ignored.txt')]);
      mock.gitNoRepository = true;
      expect(await search('ignored')).toEqual([]);
      expect(await search('a.ts')).toEqual([]);
      expect(mock.gitAsked).toEqual([]);
      mock.gitNoRepository = false;
      expect(await search('ignored')).toEqual([]);
      expect(await search('ignored')).toEqual([]);
      expect(labels(await search('a.ts'))).toEqual(['src/a.ts']);
      expect(mock.gitAsked).toHaveLength(2);
    });

    it('no repository and no .git up to the file system root: offered, asked again', async () => {
      rmSync(file('.git'), { recursive: true });
      mock.gitIgnored = new Set([file('ignored.txt')]);
      mock.gitNoRepository = true;
      expect(labels(await search('ignored'))).toEqual(['ignored.txt']);
      expect(labels(await search('ignored'))).toEqual(['ignored.txt']);
      expect(mock.gitAsked).toEqual([]);
    });

    it('checkIgnore fails: nothing of the repository is offered; one batch of checks, none for 30 s, then a later answer applies', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      mock.gitIgnored = new Set([file('ignored.txt')]);
      mock.gitFails = true;
      expect(await search('')).toEqual([]);
      // The batch, then its two halves: the repository fails as a whole.
      expect(mock.gitAsked).toHaveLength(3);
      // A lasting failure starts no `git` process per keystroke: 10 more queries, no check.
      for (let count = 0; count < 10; count++) expect(await search('')).toEqual([]);
      expect(mock.gitAsked).toHaveLength(3);
      mock.gitFails = false;
      vi.setSystemTime(Date.now() + IGNORE_FAILURE_RETRY_MS - 1000);
      expect(await search('a.ts')).toEqual([]);
      expect(mock.gitAsked).toHaveLength(3);
      vi.setSystemTime(Date.now() + 1000);
      expect(labels(await search('a.ts'))).toEqual(['src/a.ts']);
      expect(await search('ignored')).toEqual([]);
      expect(mock.gitAsked).toHaveLength(5);
    });

    it('no Git extension: offered only without a .git (also a .git file) up to the file system root', async () => {
      // A .git folder at the workspace folder: withheld.
      expect(await search('ignored')).toEqual([]);
      expect(await search('a.ts')).toEqual([]);
      rmSync(file('.git'), { recursive: true });
      expect(labels(await search('ignored'))).toEqual(['ignored.txt']);
      // A .git file (a submodule's, a linked work tree's) in a folder above the path counts too.
      writeFileSync(file('src', '.git'), 'gitdir: ../elsewhere\n');
      expect(await search('a.ts')).toEqual([]);
      expect(labels(await search('ignored'))).toEqual(['ignored.txt']);
      // With Git and its answers: dropped.
      rmSync(file('src', '.git'));
      mock.gitIgnored = new Set([file('ignored.txt')]);
      expect(await search('ignored')).toEqual([]);
    });

    it('a workspace folder inside a repository Git does not open (its .git two levels above): withheld; no .git up to the root: offered; a folder above that cannot be read: withheld', async () => {
      // `git.openRepositoryInParentFolders` is "prompt" by default: Git has no repository for it.
      const folder = file('app', 'config');
      const key = path.join(folder, 'master.key');
      mkdirSync(folder, { recursive: true });
      writeFileSync(key, 'secret\n');
      mock.folders = [{ uri: { scheme: 'file', fsPath: folder } }];
      mock.files = [Uri.file(key)];
      mock.gitNoRepository = true;
      expect(await search('master')).toEqual([]);
      expect(await ignoreStatus([key])).toEqual(new Map([[key, 'unknown']]));
      // Git off or no Git extension: the same.
      mock.gitOff = true;
      expect(await search('master')).toEqual([]);
      mock.gitOff = false;
      expect(mock.gitAsked).toEqual([]);
      // No .git in the folder or any folder above it, up to the file system root: offered.
      rmSync(file('.git'), { recursive: true });
      expect(labels(await search('master'))).toEqual(['master.key']);
      expect(await ignoreStatus([key])).toEqual(new Map([[key, 'no-repository']]));
      // A folder above the workspace folder whose .git cannot be looked up: maybe a repository.
      lstatDenied.add(file('.git'));
      expect(await search('master')).toEqual([]);
      expect(await ignoreStatus([key])).toEqual(new Map([[key, 'unknown']]));
      lstatDenied.clear();
      lstatDenied.add(path.join(path.parse(key).root, '.git'));
      expect(await ignoreStatus([key])).toEqual(new Map([[key, 'unknown']]));
    });

    it('Git off (`git.enabled` false, as a cloned repository can set it): withheld with a .git, offered without', async () => {
      mock.gitIgnored = new Set([file('ignored.txt')]);
      mock.gitOff = true;
      expect(await search('ignored')).toEqual([]);
      expect(mock.gitAsked).toEqual([]);
      rmSync(file('.git'), { recursive: true });
      expect(labels(await search('ignored'))).toEqual(['ignored.txt']);
      mock.gitOff = false;
      mock.gitNoRepository = true;
      expect(labels(await search('ignored'))).toEqual(['ignored.txt']);
    });

    it('Restricted Mode: Git is not asked; withheld with a .git, offered without', async () => {
      mock.gitIgnored = new Set([file('ignored.txt')]);
      mock.trusted = false;
      expect(await search('ignored')).toEqual([]);
      expect(await search('a.ts')).toEqual([]);
      expect(mock.gitAsked).toEqual([]);
      rmSync(file('.git'), { recursive: true });
      expect(labels(await search('a.ts'))).toEqual(['src/a.ts']);
      expect(mock.gitAsked).toEqual([]);
    });

    it('a submodule (or nested repository) Git did not open: its paths are withheld and not asked; the rest of the repository answers', async () => {
      mock.gitIgnored = new Set([file('ignored.txt')]);
      mock.gitRoot = work;
      mkdirSync(file('sm', 'deep'), { recursive: true });
      writeFileSync(file('sm', '.git'), 'gitdir: ../.git/modules/sm\n');
      for (const name of ['f.ts', 'g.ts', 'deep/h.ts']) {
        writeFileSync(file('sm', name), '');
        mock.files.push(Uri.file(file('sm', name)));
      }
      const inSubmodule = `${file('sm')}${path.sep}`;
      mock.gitRefuses = (asked) => asked.startsWith(inSubmodule);
      mock.gitRefusal = "fatal: Pathspec 'sm/f.ts' is in submodule 'sm'";
      const found = labels(await search(''));
      expect(found).toContain('src/a.ts');
      // The submodule folder itself is a path of the repository; what is in it is not offered.
      expect(found.filter((label) => label.startsWith('sm/') && label !== 'sm/')).toEqual([]);
      expect(found).not.toContain('ignored.txt');
      expect(mock.gitAsked.flat().filter((asked) => asked.startsWith(inSubmodule))).toEqual([]);
      // Nothing failed: the next query asks again and answers.
      expect(labels(await search('a.ts'))).toEqual(['src/a.ts']);
    });

    it('the Git extension does not answer in 3 s (activating): not offered this time, asked again next time', async () => {
      mock.gitHangs = true;
      const started = Date.now();
      expect(await search('')).toEqual([]);
      expect(Date.now() - started).toBeLessThan(IGNORE_CHECK_TIMEOUT_MS + 2000);
      mock.gitHangs = false;
      mock.gitIgnored = new Set([file('ignored.txt')]);
      expect(await search('ignored')).toEqual([]);
      expect(labels(await search('a.ts'))).toEqual(['src/a.ts']);
    }, 15_000);

    it('Git still looking for its repositories: not offered until it is done; no listener left behind', async () => {
      mock.gitIgnored = new Set([file('ignored.txt')]);
      mock.gitState = 'uninitialized';
      const started = Date.now();
      expect(await search('a.ts')).toEqual([]);
      expect(Date.now() - started).toBeLessThan(IGNORE_CHECK_TIMEOUT_MS + 2000);
      expect(mock.gitAsked).toEqual([]);
      // The call's deadline and the wait for Git's first look end at the same time, in either
      // order: the listener goes with the latter, a moment after the answer.
      await vi.waitFor(() => expect(gitStateListenerCount()).toBe(0), { timeout: 500 });
      // Done while a query waits: it gets the answer.
      setTimeout(gitInitialized, 50);
      expect(labels(await search('a.ts'))).toEqual(['src/a.ts']);
      expect(await search('ignored')).toEqual([]);
      expect(gitStateListenerCount()).toBe(0);
    }, 15_000);

    it('a .gitignore too costly to read (a check of 3.5 s): nothing offered in about 3 s, then no check for 30 s', async () => {
      // 120 more files: more candidates than one batch of the resolver, so the search asks Git
      // several times; only the first one waits.
      for (let index = 0; index < 120; index++) {
        writeFileSync(file('src', `m${String(index)}.txt`), '');
        mock.files.push(Uri.file(file('src', `m${String(index)}.txt`)));
      }
      mock.gitIgnored = new Set([file('ignored.txt')]);
      mock.gitCheckMs = IGNORE_CHECK_TIMEOUT_MS + 500;
      const started = Date.now();
      expect(await search('m')).toEqual([]);
      expect(Date.now() - started).toBeLessThan(IGNORE_CHECK_TIMEOUT_MS + 1500);
      expect(mock.gitAsked).toHaveLength(1);
      expect(mock.gitMostAtOnce).toBe(1);
      // Once the slow check ended, the repository counts as failing: answered at once, no check.
      while (mock.gitRunning > 0) await new Promise((resolve) => setTimeout(resolve, 50));
      const again = Date.now();
      expect(await search('m')).toEqual([]);
      expect(Date.now() - again).toBeLessThan(1000);
      expect(mock.gitAsked).toHaveLength(1);
      // 30 s later Git is asked again, and answers in time now.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + IGNORE_FAILURE_RETRY_MS);
      mock.gitCheckMs = 1;
      expect(labels(await search('a.ts'))).toEqual(['src/a.ts']);
      expect(await search('ignored')).toEqual([]);
    }, 15_000);
  });

  describe('the ignore check with a linked folder, failures and a hanging check (review rounds 2 and 3)', () => {
    it('a linked folder next to an ignored file: that file is not offered, nothing beyond the link is asked', async () => {
      mkdirSync(file('real'));
      writeFileSync(file('real', 'data.json'), '{}');
      writeFileSync(file('secrets.json'), '{}');
      symlinkSync(file('real'), file('link'));
      mock.files.push(
        Uri.file(file('link', 'data.json')),
        Uri.file(file('real', 'data.json')),
        Uri.file(file('secrets.json')),
      );
      mock.gitIgnored = new Set([file('secrets.json')]);
      // As `git check-ignore`: a batch with a path beyond a link fails as a whole.
      const beyond = `${file('link')}${path.sep}`;
      mock.gitRefuses = (asked) => asked.startsWith(beyond);
      const found = labels(await search('json'));
      expect(found).toEqual(expect.arrayContaining(['link/data.json', 'real/data.json']));
      expect(found).not.toContain('secrets.json');
      expect(mock.gitAsked.flat().filter((asked) => asked.startsWith(beyond))).toEqual([]);
      // The answers are kept: the next query asks Git nothing.
      const calls = mock.gitAsked.length;
      expect(labels(await search('json'))).not.toContain('secrets.json');
      expect(mock.gitAsked).toHaveLength(calls);
    });

    it('a batch with a path Git refuses is asked again by halves: the others get their answers', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const paths = Array.from({ length: 8 }, (_, index) => file(`f${String(index)}.txt`));
      const refused = paths[2] as string;
      const ignored = paths[5] as string;
      mock.gitIgnored = new Set([ignored]);
      mock.gitRefuses = (asked) => asked === refused;
      const status = await ignoreStatus(paths);
      expect([...status.keys()].sort()).toEqual([...paths].sort());
      expect(status.get(refused)).toBe('unknown');
      expect(status.get(ignored)).toBe('ignored');
      expect(status.get(paths[0] as string)).toBe('not-ignored');
      expect([...status.values()].filter((each) => each === 'not-ignored')).toHaveLength(6);
      // 8 fail; 0-3 fail, 4-7 answer; 0-1 answer, 2-3 fail; 2 fails, 3 answers.
      expect(mock.gitAsked).toHaveLength(7);
      // The refused path is not asked again for 30 s; the repository is not failing.
      expect(await ignoreStatus([refused])).toEqual(new Map([[refused, 'unknown']]));
      expect(mock.gitAsked).toHaveLength(7);
      expect((await ignoreStatus([paths[0] as string])).get(paths[0] as string)).toBe(
        'not-ignored',
      );
      expect(mock.gitAsked).toHaveLength(8);
      vi.setSystemTime(Date.now() + IGNORE_FAILURE_RETRY_MS);
      await ignoreStatus([refused]);
      expect(mock.gitAsked).toHaveLength(9);
    });

    it('0, 1, 200 and 10,000 paths: one check each; without a repository none, all offered', async () => {
      mock.gitIgnored = new Set([file('m1.txt')]);
      expect((await ignoreStatus([])).size).toBe(0);
      expect(mock.gitAsked).toHaveLength(0);
      expect(await ignoreStatus([file('m1.txt')])).toEqual(new Map([[file('m1.txt'), 'ignored']]));
      for (const count of [200, 10_000]) {
        const many = Array.from({ length: count }, (_, index) => file(`m${String(index)}.txt`));
        const status = await ignoreStatus(many);
        expect(status.size).toBe(count);
        expect([...status.values()].filter((each) => each === 'ignored')).toHaveLength(1);
      }
      expect(mock.gitAsked.map((asked) => asked.length)).toEqual([1, 200, 10_000]);
      // No repository: unknown while a .git is there, no-repository without; Git is not asked.
      mock.gitNoRepository = true;
      expect([...(await ignoreStatus([file('a.txt'), file('b.txt')])).values()]).toEqual([
        'unknown',
        'unknown',
      ]);
      rmSync(file('.git'), { recursive: true });
      for (const count of [0, 1, 200]) {
        const few = Array.from({ length: count }, (_, index) => file('src', `n${String(index)}`));
        const status = await ignoreStatus(few);
        expect([...status.values()]).toEqual(few.map(() => 'no-repository'));
      }
      expect(mock.gitAsked).toHaveLength(3);
    });

    it('Git refuses paths in both halves (a submodule, a link): the others get their answers, the repository is not blocked', async () => {
      const paths = Array.from({ length: 8 }, (_, index) => file(`f${String(index)}.txt`));
      const refused = new Set([paths[1] as string, paths[6] as string]);
      mock.gitIgnored = new Set([paths[4] as string]);
      mock.gitRefuses = (asked) => refused.has(asked);
      mock.gitRefusal = "fatal: Pathspec 'f1.txt' is in submodule 'f1.txt'";
      const status = await ignoreStatus(paths);
      expect(paths.filter((each) => status.get(each) === 'unknown')).toEqual([...refused]);
      expect(status.get(paths[4] as string)).toBe('ignored');
      // Not failing: another path is asked at once.
      const before = mock.gitAsked.length;
      expect((await ignoreStatus([file('other.txt')])).get(file('other.txt'))).toBe('not-ignored');
      expect(mock.gitAsked).toHaveLength(before + 1);
      // A failure that is not about a path, in both halves, does block it for 30 s.
      const fresh = Array.from({ length: 8 }, (_, index) => file(`y${String(index)}.txt`));
      mock.gitRefuses = (asked) => asked === fresh[1] || asked === fresh[6];
      mock.gitRefusal = 'fatal: unable to read the index';
      await ignoreStatus(fresh);
      const blocked = mock.gitAsked.length;
      expect((await ignoreStatus([file('later.txt')])).get(file('later.txt'))).toBe('unknown');
      expect(mock.gitAsked).toHaveLength(blocked);
    });

    it('Git failing for 1, 200 and 10,000 paths: the batch and its halves (3 checks), then none for 30 s', async () => {
      mock.gitIgnored = new Set();
      mock.gitFails = true;
      expect(await ignoreStatus([file('one.txt')])).toEqual(
        new Map([[file('one.txt'), 'unknown']]),
      );
      expect(mock.gitAsked).toHaveLength(1);
      for (const count of [200, 10_000]) {
        forgetIgnoreFailures();
        mock.gitAsked = [];
        const many = Array.from({ length: count }, (_, index) => file(`m${String(index)}.txt`));
        const status = await ignoreStatus(many);
        expect(new Set(status.values())).toEqual(new Set(['unknown']));
        expect(mock.gitAsked.map((asked) => asked.length)).toEqual([count, count / 2, count / 2]);
        expect((await ignoreStatus(many)).size).toBe(count);
        expect(await ignoreStatus([file('other.txt')])).toEqual(
          new Map([[file('other.txt'), 'unknown']]),
        );
        expect(mock.gitAsked).toHaveLength(3);
      }
      expect(MAX_IGNORE_CHECKS).toBeGreaterThanOrEqual(3);
    });

    it('one check per repository at a time; one that hangs starts no second one', async () => {
      mock.gitIgnored = new Set([file('ignored.txt')]);
      const [one, two] = await Promise.all([
        ignoreStatus([file('ignored.txt')]),
        ignoreStatus([file('src', 'a.ts')]),
      ]);
      expect(one.get(file('ignored.txt'))).toBe('ignored');
      expect(two.get(file('src', 'a.ts'))).toBe('not-ignored');
      expect(mock.gitAsked).toHaveLength(2);
      expect(mock.gitMostAtOnce).toBe(1);
      // A check that hangs: both callers give up after 3 s, the second never starts one.
      mock.gitCheckHangs = true;
      const started = Date.now();
      const hanging = await Promise.all([
        ignoreStatus([file('x1.txt')]),
        ignoreStatus([file('x2.txt')]),
      ]);
      expect(hanging.map((status) => [...status.values()])).toEqual([['unknown'], ['unknown']]);
      expect(Date.now() - started).toBeLessThan(IGNORE_CHECK_TIMEOUT_MS + 2000);
      expect(mock.gitAsked).toHaveLength(3);
      // While it hangs, a query gives up at once and starts no other check.
      const again = Date.now();
      expect(await ignoreStatus([file('x3.txt')])).toEqual(new Map([[file('x3.txt'), 'unknown']]));
      expect(Date.now() - again).toBeLessThan(1000);
      expect(mock.gitAsked).toHaveLength(3);
      expect(mock.gitMostAtOnce).toBe(1);
    }, 15_000);
  });

  describe('links in the workspace are judged by their targets (finding 3)', () => {
    it('notes.txt -> .env and cfg -> .git are not offered; a link to a plain file is', async () => {
      // Git answers (the workspace has a .git): nothing is ignored.
      mock.gitIgnored = new Set();
      symlinkSync(file('src', 'a.ts'), file('alias.ts'));
      mock.files.push(Uri.file(file('alias.ts')));
      const found = labels(await search(''));
      expect(found).toContain('alias.ts');
      expect(found).toContain('src/a.ts');
      expect(found).not.toContain('notes.txt');
      expect(found).not.toContain('cfg/config');
      expect(found).not.toContain('cfg/');
      expect(await search('config')).toEqual([]);
    });

    it('a link to an ignored target is not offered: the target is asked of Git', async () => {
      writeFileSync(file('src', 'secret.key'), 'x');
      symlinkSync(file('src', 'secret.key'), file('key.txt'));
      mock.files.push(Uri.file(file('key.txt')));
      mock.gitIgnored = new Set([file('src', 'secret.key')]);
      expect(await search('key')).toEqual([]);
      expect(mock.gitAsked.flat()).toContain(file('src', 'secret.key'));
    });
  });

  describe('hidden files and folders with the Git extension (#220)', () => {
    const hidden = ['.prettierrc.json', '.github/workflows/ci.yml', '.env', '.git/config'];
    beforeEach(() => {
      mkdirSync(file('.github', 'workflows'), { recursive: true });
      writeFileSync(file('.prettierrc.json'), '{}');
      writeFileSync(file('.github', 'workflows', 'ci.yml'), '');
      // The mock's findFiles lists them whatever its globs: the index sorts them out itself.
      mock.files.push(...hidden.map((each) => Uri.file(file(...each.split('/')))));
    });

    it('lists the visible files, then the hidden ones without .git in the room left', async () => {
      mock.gitIgnored = new Set();
      await search('');
      expect(mock.findFilesCalls).toEqual([
        { include: '**/*', exclude: '{**/.*,**/.*/**}', max: MAX_INDEX_FILES + 1 },
        {
          include: '{**/.*,**/.*/**}',
          exclude: '{**/.git,**/.git/**}',
          max: MAX_INDEX_FILES - mock.files.length + 1,
        },
      ]);
    });

    it('tracked hidden files and folders are offered; .env in .gitignore is not; nothing in .git is offered or asked', async () => {
      mock.gitIgnored = new Set([file('.env')]);
      const found = labels(await search(''));
      expect(found).toEqual(
        expect.arrayContaining([
          'src/a.ts',
          '.prettierrc.json',
          '.github/',
          '.github/workflows/',
          '.github/workflows/ci.yml',
        ]),
      );
      expect(found).not.toContain('.env');
      expect(found.filter((label) => label.startsWith('.git/') || label === 'cfg/')).toEqual([]);
      expect(labels(await search('ci.yml'))).toEqual(['.github/workflows/ci.yml']);
      expect(await search('config')).toEqual([]);
      const inGit = `${file('.git')}${path.sep}`;
      expect(mock.gitAsked.flat().filter((asked) => asked.startsWith(inGit))).toEqual([]);
    });

    it('no repository, Git off or Restricted Mode: hidden files are not offered, visible ones are', async () => {
      rmSync(file('.git'), { recursive: true });
      for (const setup of ['no repository', 'Git off', 'Restricted Mode'] as const) {
        mock.gitNoRepository = setup === 'no repository';
        mock.gitOff = setup === 'Git off';
        mock.trusted = setup !== 'Restricted Mode';
        mock.gitIgnored = new Set();
        const found = labels(await search(''));
        expect(found).toContain('src/a.ts');
        expect(found.filter((label) => label.startsWith('.'))).toEqual([]);
      }
    });

    it('a change of .git/info/exclude asks Git again about every path (kept answers dropped)', async () => {
      mock.gitIgnored = new Set();
      expect(labels(await search(''))).toEqual(
        expect.arrayContaining(['src/a.ts', '.prettierrc.json']),
      );
      // The rules change in .git/info/exclude: until the watcher says so, the kept answers hold.
      mock.gitIgnored = new Set([file('.prettierrc.json'), file('src', 'a.ts')]);
      expect(labels(await search(''))).toEqual(
        expect.arrayContaining(['src/a.ts', '.prettierrc.json']),
      );
      const [watcher] = mock.watchers;
      watcher?.changed.fire(Uri.file(file('.git', 'info', 'exclude')));
      const found = labels(await search(''));
      expect(found).not.toContain('src/a.ts');
      expect(found).not.toContain('.prettierrc.json');
    });

    it('isIgnoreRulesFile: a .gitignore, an info/exclude, a config in .git; nothing else', () => {
      expect(isIgnoreRulesFile(file('.gitignore'))).toBe(true);
      expect(isIgnoreRulesFile(file('sub', '.gitignore'))).toBe(true);
      expect(isIgnoreRulesFile(file('.git', 'info', 'exclude'))).toBe(true);
      expect(isIgnoreRulesFile('C:\\w\\.GIT\\info\\exclude')).toBe(true);
      expect(isIgnoreRulesFile(file('.git', 'config'))).toBe(true);
      expect(isIgnoreRulesFile(file('src', 'config'))).toBe(false);
      expect(isIgnoreRulesFile(file('.git', 'exclude'))).toBe(false);
      expect(isIgnoreRulesFile(file('.gitignore.bak'))).toBe(false);
      expect(isIgnoreRulesFile('')).toBe(false);
    });

    it('Git does not answer in 3 s: hidden files are not offered; once it answers, they are', async () => {
      mock.gitHangs = true;
      expect(await search('prettier')).toEqual([]);
      mock.gitHangs = false;
      mock.gitIgnored = new Set();
      expect(labels(await search('prettier'))).toEqual(['.prettierrc.json']);
    }, 15_000);
  });

  describe('hardening of hidden files (#242)', () => {
    beforeEach(() => {
      writeFileSync(file('.prettierrc.json'), '{}');
      mock.files.push(Uri.file(file('.prettierrc.json')));
    });

    it('a git.* setting change drops the kept answers; another setting does not', async () => {
      mock.gitIgnored = new Set();
      expect(labels(await search('prettier'))).toEqual(['.prettierrc.json']);
      mock.gitIgnored = new Set([file('.prettierrc.json')]);
      mock.changeConfiguration('editor.fontSize');
      expect(labels(await search('prettier'))).toEqual(['.prettierrc.json']);
      expect(mock.gitAsked).toHaveLength(1);
      mock.changeConfiguration('git.ignoredRepositories');
      expect(await search('prettier')).toEqual([]);
      expect(mock.gitAsked).toHaveLength(2);
    });

    it('Workspace Trust granted drops the kept answers', async () => {
      mock.gitIgnored = new Set();
      expect(labels(await search('prettier'))).toEqual(['.prettierrc.json']);
      mock.gitIgnored = new Set([file('.prettierrc.json')]);
      expect(labels(await search('prettier'))).toEqual(['.prettierrc.json']);
      mock.grantTrust();
      expect(await search('prettier')).toEqual([]);
    });

    it("a submodule's .git/modules/<name>/info/exclude drops the kept answers", async () => {
      mock.gitIgnored = new Set();
      expect(labels(await search('prettier'))).toEqual(['.prettierrc.json']);
      mock.gitIgnored = new Set([file('.prettierrc.json')]);
      const [watcher] = mock.watchers;
      watcher?.changed.fire(Uri.file(file('.git', 'modules', 'lib', 'info', 'exclude')));
      expect(await search('prettier')).toEqual([]);
    });

    it('isIgnoreRulesFile: the info/exclude of a submodule, at any depth', () => {
      expect(isIgnoreRulesFile(file('.git', 'modules', 'lib', 'info', 'exclude'))).toBe(true);
      expect(
        isIgnoreRulesFile(file('.git', 'modules', 'a', 'modules', 'b', 'info', 'exclude')),
      ).toBe(true);
      expect(isIgnoreRulesFile(file('sub', '.git', 'info', 'exclude'))).toBe(true);
      // Any info/exclude (security review 1, R6): one of a Git directory under another name too.
      expect(isIgnoreRulesFile(file('.bare', 'info', 'exclude'))).toBe(true);
      expect(isIgnoreRulesFile(file('modules', 'lib', 'info', 'exclude'))).toBe(true);
      expect(isIgnoreRulesFile(file('.git', 'modules', 'lib', 'config'))).toBe(true);
      expect(isIgnoreRulesFile(file('.git', 'modules', 'lib', 'info'))).toBe(false);
      expect(isIgnoreRulesFile(file('.git', 'modules', 'lib', 'exclude'))).toBe(false);
    });

    it('.bare, x.git and .repo/projects/a.git (HEAD, objects/, refs/): nothing in them is offered, though Git does not ignore it', async () => {
      const names = ['.bare', 'x.git', path.join('.repo', 'projects', 'a.git')];
      for (const name of names) {
        const folder = file(name);
        mkdirSync(path.join(folder, 'objects'), { recursive: true });
        mkdirSync(path.join(folder, 'refs'), { recursive: true });
        writeFileSync(path.join(folder, 'HEAD'), 'ref: refs/heads/main\n');
        writeFileSync(path.join(folder, 'config'), '[remote "origin"]\n');
        mock.files.push(Uri.file(path.join(folder, 'config')));
      }
      // Two of the three: not a Git directory, offered.
      mkdirSync(file('plain', 'objects'), { recursive: true });
      writeFileSync(file('plain', 'HEAD'), '');
      writeFileSync(file('plain', 'config'), '');
      mock.files.push(Uri.file(file('plain', 'config')));
      mock.gitIgnored = new Set();
      expect(labels(await search('config'))).toEqual(['plain/config']);
      expect(labels(await search('git'))).not.toContain('x.git/');
    });

    it('.vscode/ whose other entries are ignored (.vscode/* and !settings.json) is not offered; settings.json is; .github/ is', async () => {
      mkdirSync(file('.vscode'));
      mkdirSync(file('.github'));
      writeFileSync(file('.vscode', 'settings.json'), '{}');
      writeFileSync(file('.vscode', 'launch.local.json'), '{}');
      writeFileSync(file('.github', 'dependabot.yml'), '');
      mock.files.push(
        ...['settings.json', 'launch.local.json'].map((name) => Uri.file(file('.vscode', name))),
        Uri.file(file('.github', 'dependabot.yml')),
      );
      mock.gitIgnored = new Set([file('.vscode', 'launch.local.json')]);
      expect(labels(await search('vscode'))).toEqual(['.vscode/settings.json']);
      expect(labels(await search('github'))).toEqual(['.github/', '.github/dependabot.yml']);
    });

    describe('a pick runs the checks of @ again (security review 1, R1)', () => {
      const picked: { sessionID: string; items: readonly ContextItem[] }[] = [];
      const deps: ContextCommandDeps = {
        chats: {
          recentSessionID: 's1',
          activeSessionID: 's1',
          addContext: (sessionID, items) => {
            picked.push({ sessionID, items });
            return true;
          },
        },
        newSession: () => Promise.resolve(undefined),
        logger: { debug: () => undefined },
      };
      const pick = (candidate: ContextCandidate) =>
        addMentioned(deps, 's1', candidate, (each) => service.stillOffered(each));

      beforeEach(() => {
        picked.length = 0;
        mkdirSync(file('.github'));
        writeFileSync(file('.github', 'dependabot.yml'), '');
        mock.files.push(Uri.file(file('.github', 'dependabot.yml')));
      });

      it('a hidden folder offered, then an ignored entry in it before the pick: not added, with a warning', async () => {
        mock.gitIgnored = new Set([file('.github', 'secret.env')]);
        expect(labels(await search('github'))).toContain('.github/');
        writeFileSync(file('.github', 'secret.env'), 'TOKEN=x\n');
        await pick({ kind: 'folder', path: file('.github') });
        expect(picked).toEqual([]);
        expect(mock.notifications.map((each) => each.kind)).toEqual(['warning']);
        expect(mock.notifications[0]?.message).toContain('.github');
        // Without it, the pick goes through.
        rmSync(file('.github', 'secret.env'));
        await pick({ kind: 'folder', path: file('.github') });
        expect(picked).toHaveLength(1);
      });

      it('a link offered, then turned to the config of a Git directory under another name: not added', async () => {
        const bare = file('x.git');
        mkdirSync(path.join(bare, 'objects'), { recursive: true });
        mkdirSync(path.join(bare, 'refs'));
        writeFileSync(path.join(bare, 'HEAD'), 'ref: refs/heads/main\n');
        writeFileSync(path.join(bare, 'config'), '[remote "origin"]\n');
        symlinkSync(file('src', 'a.ts'), file('alias.ts'));
        mock.files.push(Uri.file(file('alias.ts')));
        mock.gitIgnored = new Set();
        expect(labels(await search('alias'))).toEqual(['alias.ts']);
        rmSync(file('alias.ts'));
        symlinkSync(path.join(bare, 'config'), file('alias.ts'));
        await pick({ kind: 'file', path: file('alias.ts') });
        expect(picked).toEqual([]);
        // A plain file still goes through; a selection is never an @ pick.
        await pick({ kind: 'file', path: file('src', 'a.ts') });
        expect(picked).toHaveLength(1);
        expect(await service.stillOffered({ kind: 'selection', path: file('src', 'a.ts') })).toBe(
          false,
        );
      });
    });
  });

  describe("OpenCode's finder past the index's cap (finding 7)", () => {
    it('drops absolute, leaving, .git and too long entries; keeps plain and hidden ones (#220)', () => {
      const entries = (written: string[]) =>
        finderEntries(
          work,
          written.map((each): Json => ({ path: each })),
          1000,
        ).map((entry) => path.relative(work, entry.path));
      expect(
        entries([
          '/etc/passwd',
          '../x',
          'a/../../x',
          'a\\..\\..\\x',
          'C:x',
          'c:/x',
          '//srv/share',
          '\\\\srv\\share',
          '.git/config',
          '.git',
          '.git/',
          'a/.GIT/HEAD',
          'sub/.git',
          '.git./x',
          '',
          '/',
          'x'.repeat(5000),
          'src/a.ts',
          'src/',
          'a/.env',
          '.github/ci.yml',
          '.gitignore',
        ]),
      ).toEqual([
        path.join('src', 'a.ts'),
        'src',
        path.join('a', '.env'),
        path.join('.github', 'ci.yml'),
        '.gitignore',
      ]);
      // A path of exactly the cap is read; one more character is not.
      const longest = `${'d/'.repeat(MAX_FINDER_PATH_LENGTH / 2 - 1)}ab`;
      expect(longest).toHaveLength(MAX_FINDER_PATH_LENGTH);
      expect(entries([longest])).toHaveLength(1);
      expect(entries([`${longest}c`])).toEqual([]);
    });

    it('0, 1 and n entries; a folder by its slash or its type; at most the limit', () => {
      expect(finderEntries(work, [], 200)).toEqual([]);
      expect(finderEntries(work, [{ path: 'a.ts' }], 200)).toEqual([
        { path: file('a.ts'), kind: 'file' },
      ]);
      expect(finderEntries(work, [{ path: 'dir', type: 'directory' }], 200)).toEqual([
        { path: file('dir'), kind: 'folder' },
      ]);
      const many = Array.from({ length: 500 }, (_, index): Json => ({ path: `f${String(index)}` }));
      expect(finderEntries(work, many, 200)).toHaveLength(200);
      // Not a string, or no path at all.
      expect(finderEntries(work, [{ path: 7 }, {}, { path: null }], 200)).toEqual([]);
    });

    it('a search past the cap offers only what passes every filter', async () => {
      // Git answers (the workspace has a .git): only .env is ignored.
      mock.gitIgnored = new Set([file('.env')]);
      writeFileSync(file('.prettierrc.json'), '{}');
      mock.files = Array.from({ length: 3 }, (_, index) =>
        Uri.file(file('src', `f${String(index)}.ts`)),
      );
      for (const each of mock.files) writeFileSync(each.fsPath, '');
      // The index of this test holds 2 files, so a typed query goes to the finder.
      (service.index as unknown as { max: number }).max = 2;
      finder = [
        { path: 'src/a.ts' },
        { path: '.env' },
        { path: 'notes.txt' },
        { path: 'cfg/config' },
        { path: '../work/src/a.ts' },
        { path: '/etc/passwd' },
        { path: 'missing.ts' },
        { path: '.git/config' },
        { path: '.prettierrc.json' },
      ];
      expect(labels(await search('a'))).toEqual(['src/a.ts', '.prettierrc.json']);
    });
  });
});
