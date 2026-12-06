// SPEC-CHAT-09 (#169, security review): the VS Code glue of the @-mentions (chat/mentionHost.ts)
// with the real ignore check of the Git extension's API (contextCommands.ts `ignoreStatus`), the
// real resolver on a real file system with links, and the sanitizing of OpenCode's finder.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../../src/api/client';
import type { Json } from '../../src/api/json';
import {
  forgetIgnoreFailures,
  IGNORE_CHECK_TIMEOUT_MS,
  IGNORE_FAILURE_RETRY_MS,
  ignoreStatus,
  MAX_IGNORE_CHECKS,
} from '../../src/chat/contextCommands';
import { finderEntries, MAX_FINDER_PATH_LENGTH, MentionService } from '../../src/chat/mentionHost';
import type { MentionTarget } from '../../src/chat/mentions';
import { mock, Uri } from './vscode-mock';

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

  describe('ignored files: an unknown answer is not kept (finding 2)', () => {
    it('no repository yet: offered, asked again; once Git answers, dropped and kept', async () => {
      mock.gitIgnored = new Set([file('ignored.txt')]);
      mock.gitNoRepository = true;
      expect(labels(await search('ignored'))).toEqual(['ignored.txt']);
      expect(labels(await search('ignored'))).toEqual(['ignored.txt']);
      expect(mock.gitAsked).toEqual([]);
      mock.gitNoRepository = false;
      expect(await search('ignored')).toEqual([]);
      expect(await search('ignored')).toEqual([]);
      expect(mock.gitAsked).toHaveLength(1);
    });

    it('checkIgnore fails: offered; not asked again for 30 s, then a later answer applies', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      mock.gitIgnored = new Set([file('ignored.txt')]);
      mock.gitFails = true;
      expect(labels(await search('ignored'))).toEqual(['ignored.txt']);
      // A lasting failure starts no `git` process per keystroke: 10 more queries, no check.
      for (let count = 0; count < 10; count++) {
        expect(labels(await search('ignored'))).toEqual(['ignored.txt']);
      }
      expect(mock.gitAsked).toHaveLength(1);
      mock.gitFails = false;
      vi.setSystemTime(Date.now() + IGNORE_FAILURE_RETRY_MS - 1000);
      expect(labels(await search('ignored'))).toEqual(['ignored.txt']);
      expect(mock.gitAsked).toHaveLength(1);
      vi.setSystemTime(Date.now() + 1000);
      expect(await search('ignored')).toEqual([]);
      expect(await search('ignored')).toEqual([]);
      expect(mock.gitAsked).toHaveLength(2);
    });

    it('no Git extension: nothing is ignored, nothing kept; it is asked again', async () => {
      expect(labels(await search('ignored'))).toEqual(['ignored.txt']);
      mock.gitIgnored = new Set([file('ignored.txt')]);
      expect(await search('ignored')).toEqual([]);
    });

    it('the Git extension does not answer in 3 s: offered this time, asked again next time', async () => {
      mock.gitHangs = true;
      const started = Date.now();
      expect(labels(await search('ignored'))).toEqual(['ignored.txt']);
      expect(Date.now() - started).toBeLessThan(IGNORE_CHECK_TIMEOUT_MS + 2000);
      mock.gitHangs = false;
      mock.gitIgnored = new Set([file('ignored.txt')]);
      expect(await search('ignored')).toEqual([]);
    }, 15_000);
  });

  describe('the ignore check with a linked folder, failures and a hanging check (review round 2)', () => {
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
      expect([...status.keys()].sort()).toEqual(paths.filter((each) => each !== refused).sort());
      expect(status.get(ignored)).toBe(true);
      expect(status.get(paths[0] as string)).toBe(false);
      // 8 fail; 0-3 fail, 0-1 answer; 2-3 fail, 2 fails, 3 answers; 4-7 answer.
      expect(mock.gitAsked).toHaveLength(7);
      // The refused path is not asked again for 30 s.
      expect((await ignoreStatus([refused])).size).toBe(0);
      expect(mock.gitAsked).toHaveLength(7);
      vi.setSystemTime(Date.now() + IGNORE_FAILURE_RETRY_MS);
      await ignoreStatus([refused]);
      expect(mock.gitAsked).toHaveLength(8);
      // 0 paths ask nothing.
      expect((await ignoreStatus([])).size).toBe(0);
      expect(mock.gitAsked).toHaveLength(8);
    });

    it(`Git failing for 200 paths: at most ${String(MAX_IGNORE_CHECKS)} checks, then none for 30 s`, async () => {
      mock.gitIgnored = new Set();
      mock.gitFails = true;
      const many = Array.from({ length: 200 }, (_, index) => file(`m${String(index)}.txt`));
      expect((await ignoreStatus(many)).size).toBe(0);
      expect(mock.gitAsked).toHaveLength(MAX_IGNORE_CHECKS);
      expect((await ignoreStatus(many)).size).toBe(0);
      expect(mock.gitAsked).toHaveLength(MAX_IGNORE_CHECKS);
    });

    it('one check per repository at a time; one that hangs starts no second one', async () => {
      mock.gitIgnored = new Set([file('ignored.txt')]);
      const [one, two] = await Promise.all([
        ignoreStatus([file('ignored.txt')]),
        ignoreStatus([file('src', 'a.ts')]),
      ]);
      expect(one.get(file('ignored.txt'))).toBe(true);
      expect(two.get(file('src', 'a.ts'))).toBe(false);
      expect(mock.gitAsked).toHaveLength(2);
      expect(mock.gitMostAtOnce).toBe(1);
      // A check that hangs: both callers give up after 3 s, the second never starts one.
      mock.gitCheckHangs = true;
      const started = Date.now();
      const hanging = await Promise.all([
        ignoreStatus([file('x1.txt')]),
        ignoreStatus([file('x2.txt')]),
      ]);
      expect(hanging.map((status) => status.size)).toEqual([0, 0]);
      expect(Date.now() - started).toBeLessThan(IGNORE_CHECK_TIMEOUT_MS + 2000);
      expect(mock.gitAsked).toHaveLength(3);
      // While it hangs, a query gives up at once and starts no other check.
      const again = Date.now();
      expect((await ignoreStatus([file('x3.txt')])).size).toBe(0);
      expect(Date.now() - again).toBeLessThan(1000);
      expect(mock.gitAsked).toHaveLength(3);
      expect(mock.gitMostAtOnce).toBe(1);
    }, 15_000);
  });

  describe('links in the workspace are judged by their targets (finding 3)', () => {
    it('notes.txt -> .env and cfg -> .git are not offered; a link to a plain file is', async () => {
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

  describe("OpenCode's finder past the index's cap (finding 7)", () => {
    it('drops absolute, leaving, hidden and too long entries; keeps plain ones', () => {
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
          'a/.env',
          '',
          '/',
          'x'.repeat(5000),
          'src/a.ts',
          'src/',
        ]),
      ).toEqual([path.join('src', 'a.ts'), 'src']);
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
      ];
      expect(labels(await search('a'))).toEqual(['src/a.ts']);
    });
  });
});
