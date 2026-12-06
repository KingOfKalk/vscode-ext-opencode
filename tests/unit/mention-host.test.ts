// SPEC-CHAT-09 (#169, security review): the VS Code glue of the @-mentions (chat/mentionHost.ts)
// with the real ignore check of the Git extension's API (contextCommands.ts `ignoreStatus`), the
// real resolver on a real file system with links, and the sanitizing of OpenCode's finder.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ApiClient } from '../../src/api/client';
import type { Json } from '../../src/api/json';
import { IGNORE_CHECK_TIMEOUT_MS } from '../../src/chat/contextCommands';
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

    it('checkIgnore fails: offered, asked again; a later answer applies', async () => {
      mock.gitIgnored = new Set([file('ignored.txt')]);
      mock.gitFails = true;
      expect(labels(await search('ignored'))).toEqual(['ignored.txt']);
      expect(labels(await search('ignored'))).toEqual(['ignored.txt']);
      expect(mock.gitAsked).toHaveLength(2);
      mock.gitFails = false;
      expect(await search('ignored')).toEqual([]);
      expect(await search('ignored')).toEqual([]);
      expect(mock.gitAsked).toHaveLength(3);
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
