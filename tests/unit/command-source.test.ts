// SPEC-CHAT-08 (#170 owner decision 2, security review B1/S3): where one of OpenCode's commands is
// defined for a session folder, in real temporary folders. The paths are OpenCode 2.4.1's (see
// `src/chat/commandSource.ts`); the contract probe "the files a command is defined in" pins them.
// 0, 1, n and very large: no file, one, several of them up the folders; empty, 1 MiB and too
// large templates; invalid JSON(C).
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  commandSource,
  fileReader,
  foldersUp,
  MAX_SOURCE_BYTES,
  parseJsonc,
  shownPath,
  sourcePaths,
} from '../../src/chat/commandSource';

let root: string;
let work: string;

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const reader = { read: fileReader.read, home: () => join(root, 'home') };
const lookup = (name: string, folder = work) => commandSource(folder, name, reader);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'oc-command-source-'));
  work = join(root, 'repo', 'work');
  mkdirSync(work, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('parseJsonc: JSON with comments and trailing commas, as OpenCode reads opencode.jsonc', () => {
  it('reads comments, trailing commas and a BOM; keeps // and /* inside strings', () => {
    expect(
      parseJsonc('\uFEFF{\n // a comment\n "a": "x // y /* z */", /* more */\n "b": [1, 2,],\n}'),
    ).toEqual({ a: 'x // y /* z */', b: [1, 2] });
    expect(parseJsonc('{"q": "say \\"hi\\", // not a comment"}')).toEqual({
      q: 'say "hi", // not a comment',
    });
    expect(parseJsonc('{}')).toEqual({});
  });

  it('is undefined for what is not JSON(C): an open string, an open comment, junk, empty', () => {
    for (const text of ['', '{', '{"a": "x}', '{"a": 1 /* open', '{a: 1}', 'not json', '{"a":,}']) {
      expect(parseJsonc(text), text).toBeUndefined();
    }
  });
});

describe('sourcePaths and foldersUp: the files OpenCode reads a command from', () => {
  it('walks from the folder up to the root, the nearest .opencode first, then the direct files', () => {
    const folders = foldersUp(work);
    expect(folders[0]).toBe(work);
    expect(folders.at(-1)).toBe(dirname(folders.at(-1) ?? ''));
    const paths = sourcePaths(work, 'review').map((one) => one.path);
    expect(paths.slice(0, 4)).toEqual([
      join(work, '.opencode', 'commands', 'review.md'),
      join(work, '.opencode', 'command', 'review.md'),
      join(work, '.opencode', 'opencode.jsonc'),
      join(work, '.opencode', 'opencode.json'),
    ]);
    expect(paths.at(-folders.length * 2)).toBe(join(work, 'opencode.jsonc'));
    expect(paths).toHaveLength(folders.length * 6);
  });

  it('looks a nested name up below commands/, and a name no file can have only in JSON', () => {
    expect(sourcePaths(work, 'git/commit')[0]?.path).toBe(
      join(work, '.opencode', 'commands', 'git', 'commit.md'),
    );
    for (const name of ['../../etc/passwd', 'a\\b', 'c:x', 'a//b', './x']) {
      expect(
        sourcePaths(work, name).every((one) => one.kind === 'json'),
        name,
      ).toBe(true);
    }
  });
});

describe('commandSource: the files that define a command for a folder', () => {
  it('finds none for a command of OpenCode itself, the global configuration or a plugin (0)', async () => {
    expect(await lookup('init')).toEqual({ files: [] });
    // A JSON file without the command, or with others, does not count.
    write(join(work, 'opencode.json'), '{"command": {"other": {"template": "x"}}, "model": "m"}');
    expect(await lookup('init')).toEqual({ files: [] });
  });

  it('finds one Markdown file in .opencode/commands or .opencode/command, with its whole text (1)', async () => {
    write(
      join(work, '.opencode', 'commands', 'review.md'),
      '---\ndescription: R\n---\nReview $1\n',
    );
    expect(await lookup('review')).toEqual({
      files: [
        {
          path: join(work, '.opencode', 'commands', 'review.md'),
          content: '---\ndescription: R\n---\nReview $1\n',
        },
      ],
    });
    write(join(work, '.opencode', 'command', 'ship.md'), 'Ship');
    expect((await lookup('ship')).files.map((one) => one.path)).toEqual([
      join(work, '.opencode', 'command', 'ship.md'),
    ]);
    write(join(work, '.opencode', 'commands', 'git', 'commit.md'), 'Commit');
    expect((await lookup('git/commit')).files).toHaveLength(1);
  });

  it('finds the entry of opencode.json(c), `command.<name>` and `commands.<name>`, not the rest of the file', async () => {
    write(
      join(work, 'opencode.jsonc'),
      '{\n  // mine\n  "model": "a",\n  "command": {"review": {"template": "R1",},},\n}',
    );
    const first = await lookup('review');
    expect(first.files.map((one) => one.path)).toEqual([join(work, 'opencode.jsonc')]);
    // Another setting of the file changes nothing; the template does.
    write(
      join(work, 'opencode.jsonc'),
      '{"model": "b", "command": {"review": {"template": "R1"}}}',
    );
    expect((await lookup('review')).files[0]?.content).toBe(first.files[0]?.content);
    write(join(work, 'opencode.jsonc'), '{"command": {"review": {"template": "R2"}}}');
    expect((await lookup('review')).files[0]?.content).not.toBe(first.files[0]?.content);
    write(join(work, '.opencode', 'opencode.json'), '{"commands": {"review": {"template": "N"}}}');
    expect((await lookup('review')).files.map((one) => one.path)).toEqual([
      join(work, '.opencode', 'opencode.json'),
      join(work, 'opencode.jsonc'),
    ]);
  });

  it('folds in the files a `{file:}` of the entry pulls in, relative to the JSON file or `~/`', async () => {
    write(join(work, 'prompts', 'review.md'), 'Template A');
    write(join(root, 'home', 'p.md'), 'Home');
    write(
      join(work, 'opencode.json'),
      '{"command": {"review": {"template": "{file:./prompts/review.md} {file:~/p.md} {file:missing.md}"}}}',
    );
    const before = (await lookup('review')).files[0]?.content ?? '';
    expect(before).toContain('Template A');
    expect(before).toContain('Home');
    write(join(work, 'prompts', 'review.md'), 'Template B');
    const after = await lookup('review');
    expect(after.failed).toBeUndefined();
    expect(after.files[0]?.content).toContain('Template B');
  });

  it('finds n files up the folders, the one OpenCode loads last first (n)', async () => {
    const parent = dirname(work);
    write(join(parent, '.opencode', 'commands', 'review.md'), 'Parent');
    write(join(parent, 'opencode.json'), '{"command": {"review": {"template": "P"}}}');
    write(join(work, '.opencode', 'commands', 'review.md'), 'Work');
    write(join(work, '.opencode', 'command', 'review.md'), 'Work singular');
    const { files } = await lookup('review');
    expect(files.map((one) => shownPath(work, one.path))).toEqual([
      '.opencode/commands/review.md',
      '.opencode/command/review.md',
      join(parent, '.opencode', 'commands', 'review.md'),
      join(parent, 'opencode.json'),
    ]);
  });

  it('reads an empty template and one of 1 MiB; one past MAX_SOURCE_BYTES fails closed (very large)', async () => {
    write(join(work, '.opencode', 'commands', 'empty.md'), '');
    expect((await lookup('empty')).files).toEqual([
      { path: join(work, '.opencode', 'commands', 'empty.md'), content: '' },
    ]);
    write(join(work, '.opencode', 'commands', 'big.md'), 'b'.repeat(1024 * 1024));
    const big = await lookup('big');
    expect(big.failed).toBeUndefined();
    expect(big.files[0]?.content).toHaveLength(1024 * 1024);
    write(join(work, '.opencode', 'commands', 'huge.md'), 'h'.repeat(MAX_SOURCE_BYTES + 1));
    expect(await lookup('huge')).toEqual({
      files: [],
      failed: join(work, '.opencode', 'commands', 'huge.md'),
    });
  });

  it('fails closed on an opencode.json(c) it cannot parse, and goes on with the other files', async () => {
    write(join(work, 'opencode.jsonc'), '{"command": {"review": ');
    write(join(work, '.opencode', 'commands', 'review.md'), 'Work');
    const source = await lookup('review');
    expect(source.failed).toBe(join(work, 'opencode.jsonc'));
    expect(source.files.map((one) => one.path)).toEqual([
      join(work, '.opencode', 'commands', 'review.md'),
    ]);
    // An array or a string is no configuration either.
    write(join(work, 'opencode.jsonc'), '[1, 2]');
    expect((await lookup('review')).failed).toBe(join(work, 'opencode.jsonc'));
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'fails closed on a file it may not read',
    async () => {
      const path = join(work, '.opencode', 'commands', 'secret.md');
      write(path, 'x');
      chmodSync(path, 0o000);
      expect((await lookup('secret')).failed).toBe(path);
      chmodSync(path, 0o600);
    },
  );

  it('takes a folder named like a template for no file', async () => {
    mkdirSync(join(work, '.opencode', 'commands', 'dir.md'), { recursive: true });
    expect(await lookup('dir')).toEqual({ files: [] });
  });
});

describe('shownPath', () => {
  it('shows a path in the folder relative to it with /, any other whole', () => {
    expect(shownPath(work, join(work, '.opencode', 'commands', 'a.md'))).toBe(
      '.opencode/commands/a.md',
    );
    expect(shownPath(work, join(root, 'other', 'opencode.json'))).toBe(
      join(root, 'other', 'opencode.json'),
    );
    expect(shownPath(work, `${work}-sibling/opencode.json`)).toBe(`${work}-sibling/opencode.json`);
  });
});
