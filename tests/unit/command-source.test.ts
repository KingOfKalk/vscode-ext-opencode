// SPEC-CHAT-08 (#170 owner decision 2, security review of PR #198: B1, S3 and round 3): where one of
// OpenCode's commands is defined for a session folder, in real temporary folders. The paths are
// OpenCode 2.4.1's (see `src/chat/commandSource.ts`); the contract probes "where OpenCode reads a
// command from" and "what OpenCode reads of a JSON(C) file" pin them.
// 0, 1, n and very large: no file, one, several of them up the folders; empty, 1 MiB and too
// large templates; 0, 1, 3, MAX_FILE_REFERENCES and one more `{file:}`s; invalid JSON(C).
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type CommandSource,
  commandSource,
  fileReader,
  fileReferences,
  foldersUp,
  hasPrototypeKey,
  LOOKUP_DEADLINE_MS,
  markdownCommandName,
  MAX_FILE_CALLS,
  MAX_FILE_REFERENCES,
  MAX_LISTED_ENTRIES,
  MAX_LOOKUP_BYTES,
  MAX_NAME_FILES,
  MAX_SOURCE_BYTES,
  parseJsonc,
  shownPath,
  sourcePaths,
  specialPath,
  throughSpecial,
  WALK_DEADLINE_MS,
} from '../../src/chat/commandSource';

let root: string;
let work: string;
let env: Record<string, string | undefined>;

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const reader = { read: fileReader.read, home: () => join(root, 'home'), env: () => env };
const lookup = (name: string, folder = work) => commandSource(folder, name, reader);
/** The content of the file at `path` of a lookup (what counts of it for the allowance). */
const contentOf = (source: CommandSource, path: string) =>
  source.files.find((file) => file.path === path)?.content;
const posix = process.platform !== 'win32';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'oc-command-source-'));
  work = join(root, 'repo', 'work');
  mkdirSync(work, { recursive: true });
  env = {};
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

  it('ends a line comment at `\\r` as at `\\n`, as jsonc-parser does (round 4)', () => {
    expect(Object.keys(parseJsonc('{"a":1 // c\r,"__proto__":{"b":2}}') as object)).toEqual([
      'a',
      '__proto__',
    ]);
    expect(hasPrototypeKey(parseJsonc('{"a":1 // c\r,"__proto__":{"b":2}}'))).toBe(true);
    expect(parseJsonc('{"a":1 // c\r\n,"b":2}')).toEqual({ a: 1, b: 2 });
    expect(parseJsonc('{"a":1 // c, "b": 2}')).toBeUndefined();
  });
});

describe('fileReferences and hasPrototypeKey: what OpenCode reads of a raw JSON(C) text', () => {
  it('finds the `{file:}`s of the raw text anywhere, as written, not on a `//` line (0, 1, n)', () => {
    expect(fileReferences('{"a": 1}')).toEqual([]);
    expect(fileReferences('{"t": "{file:./a.md}"}').map((one) => one.path)).toEqual(['./a.md']);
    const text =
      '{"{file:./key.txt}": {"t": "{file:./t\\u002emd} {file:~/h.md}"},\n  // {file:/proc/x}\n "x": 1 /* {file:/c.md} */}';
    expect(fileReferences(text).map((one) => one.path)).toEqual([
      './key.txt',
      './t\\u002emd',
      '~/h.md',
      '/c.md',
    ]);
  });

  it('finds a key `__proto__`, `constructor` or `prototype` at any depth, not such a value', () => {
    expect(hasPrototypeKey(parseJsonc('{"__proto__": {"commands": {}}}'))).toBe(true);
    expect(hasPrototypeKey(parseJsonc('{"\\u005f_proto__": {}}'))).toBe(true);
    expect(hasPrototypeKey(parseJsonc('{"a": [{"b": {"constructor": 1}}]}'))).toBe(true);
    expect(hasPrototypeKey(parseJsonc('{"commands": {"prototype": {}}}'))).toBe(true);
    expect(hasPrototypeKey(parseJsonc('{"t": "explain the constructor and __proto__"}'))).toBe(
      false,
    );
    expect(hasPrototypeKey(undefined)).toBe(false);
    // Very deep: no recursion.
    expect(
      hasPrototypeKey(parseJsonc(`${'{"a":'.repeat(10_000)}{"__proto__":1}${'}'.repeat(10_000)}`)),
    ).toBe(true);
  });

  it('takes /proc, /dev and /sys (and the device namespace of Windows) for special', () => {
    for (const path of ['/proc', '/proc/self/cwd/t.md', '/dev/stdin', '/sys/kernel', '/dev']) {
      expect(specialPath(path, '/'), path).toBe(true);
    }
    for (const path of ['/procs/a', '/home/dev/a', '/', '/work/proc']) {
      expect(specialPath(path, '/'), path).toBe(false);
    }
    expect(specialPath('\\\\.\\C:', '\\')).toBe(true);
    expect(specialPath('\\\\?\\C:\\a', '\\')).toBe(true);
    expect(specialPath('C:\\proc\\a', '\\')).toBe(false);
  });

  it.skipIf(!posix)('follows links itself to see a path through /proc', async () => {
    symlinkSync('/proc/self/cwd', join(work, 'cwd'));
    symlinkSync(join(work, 'cwd'), join(work, 'hop'));
    expect(await throughSpecial(join(work, 'cwd', 't.md'))).toBe(true);
    expect(await throughSpecial(join(work, 'hop', 'missing', 't.md'))).toBe(true);
    expect(await throughSpecial('/proc/self/cwd/t.md')).toBe(true);
    expect(await throughSpecial(join(work, 'missing', 't.md'))).toBe(false);
    symlinkSync(join(work, 'loop'), join(work, 'loop'));
    expect(await throughSpecial(join(work, 'loop', 'x'))).toBe(true);
  });
});

describe('sourcePaths and foldersUp: the files OpenCode reads a command from', () => {
  it('walks from the folder up to the root, the nearest .opencode first, then the direct files', () => {
    const folders = foldersUp(work);
    expect(folders[0]).toBe(work);
    expect(folders.at(-1)).toBe(dirname(folders.at(-1) ?? ''));
    const paths = sourcePaths(work);
    expect(paths.slice(0, 3)).toEqual([
      { path: join(work, '.opencode'), kind: 'markdown' },
      { path: join(work, '.opencode', 'opencode.jsonc'), kind: 'json' },
      { path: join(work, '.opencode', 'opencode.json'), kind: 'json' },
    ]);
    expect(paths.at(-folders.length * 2)?.path).toBe(join(work, 'opencode.jsonc'));
    expect(paths).toHaveLength(folders.length * 5);
  });

  it('names a Markdown file as OpenCode does: `\\` as `/`, no `command(s)/`, no `.md` (round 4)', () => {
    const project = join(work, '.opencode');
    const name = (path: string) => markdownCommandName(project, join(project, path));
    expect(name('commands/review.md')).toBe('review');
    expect(name('command/git/commit.md')).toBe('git/commit');
    expect(name('commands/a\\b.md')).toBe('a/b');
    expect(name('commands/a:b.md')).toBe('a:b');
    expect(name('commands/.hidden/x.md')).toBe('.hidden/x');
  });
});

describe('commandSource: the files that count for a command in a folder', () => {
  it('finds none for a command of OpenCode itself, the global configuration or a plugin (0)', async () => {
    expect(await lookup('init')).toEqual({ files: [] });
  });

  it('counts every opencode.json(c) of the walk, also one that does not name the command (it fails closed, round 5)', async () => {
    write(join(work, 'opencode.json'), '{"command": {"other": {"template": "x"}}, "model": "m"}');
    const source = await lookup('init');
    expect(source.failed).toBe(join(work, 'opencode.json'));
    expect(source.notFound).toBe(true);
    expect(source.files.map(({ path, defines }) => ({ path, defines }))).toEqual([
      { path: join(work, 'opencode.json'), defines: false },
    ]);
    // Any change of the file counts: OpenCode may read the command from it in another way.
    const before = contentOf(source, join(work, 'opencode.json'));
    write(join(work, 'opencode.json'), '{"command": {"other": {"template": "x"}}, "model": "n"}');
    expect(contentOf(await lookup('init'), join(work, 'opencode.json'))).not.toBe(before);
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
          defines: true,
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

  it('finds the entry of opencode.json(c), `command.<name>` and `commands.<name>`, and counts the whole raw text', async () => {
    const path = join(work, 'opencode.jsonc');
    write(path, '{\n  // mine\n  "model": "a",\n  "command": {"review": {"template": "R1",},},\n}');
    const first = await lookup('review');
    expect(first.files).toEqual([
      { path, content: expect.stringContaining('// mine') as string, defines: true },
    ]);
    write(path, '{"model": "b", "command": {"review": {"template": "R1"}}}');
    expect(contentOf(await lookup('review'), path)).not.toBe(contentOf(first, path));
    write(join(work, '.opencode', 'opencode.json'), '{"commands": {"review": {"template": "N"}}}');
    expect((await lookup('review')).files.map((one) => one.path)).toEqual([
      join(work, '.opencode', 'opencode.json'),
      path,
    ]);
  });

  it('counts the files the `{file:}`s pull in, relative to the JSON file or `~/`; Open File opens a template that is one', async () => {
    write(join(work, 'prompts', 'review.md'), 'Template A');
    write(join(root, 'home', 'p.md'), 'Home');
    const path = join(work, 'opencode.json');
    write(
      path,
      '{"command": {"review": {"template": "{file:./prompts/review.md}", "description": "{file:~/p.md} {file:missing.md}"}}}',
    );
    const before = await lookup('review');
    expect(before.failed).toBeUndefined();
    expect(before.files[0]?.open).toBe(join(work, 'prompts', 'review.md'));
    write(join(work, 'prompts', 'review.md'), 'Template B');
    const after = await lookup('review');
    expect(after.failed).toBeUndefined();
    expect(contentOf(after, path)).not.toBe(contentOf(before, path));
    write(join(root, 'home', 'p.md'), 'Home 2');
    expect(contentOf(await lookup('review'), path)).not.toBe(contentOf(after, path));
    // A missing file is empty, as OpenCode makes it; created later, it counts.
    write(join(work, 'missing.md'), 'now here');
    expect(contentOf(await lookup('review'), path)).not.toBe(contentOf(after, path));
  });

  it('reads 0, 1, 3 and MAX_FILE_REFERENCES `{file:}`s; one more fails closed (very large)', async () => {
    const path = join(work, 'opencode.json');
    for (const count of [0, 1, 3, MAX_FILE_REFERENCES]) {
      const tokens = Array.from({ length: count }, (_, index) => `{file:./p${String(index)}.md}`);
      write(path, JSON.stringify({ command: { review: { template: `x ${tokens.join(' ')}` } } }));
      const source = await lookup('review');
      expect(source.failed, String(count)).toBeUndefined();
      expect(source.files[0]?.defines).toBe(true);
    }
    const tokens = Array.from({ length: MAX_FILE_REFERENCES + 1 }, () => '{file:./p.md}');
    write(path, JSON.stringify({ command: { review: { template: tokens.join(' ') } } }));
    expect(await lookup('review')).toEqual({ files: [], failed: path });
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
      { path: join(work, '.opencode', 'commands', 'empty.md'), content: '', defines: true },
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

  it.skipIf(!posix || process.getuid?.() === 0)(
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
    expect(await lookup('dir')).toEqual({
      files: [],
      failed: join(work, '.opencode'),
      notFound: true,
    });
  });
});

describe('commandSource: what the lookup by name does not see fails closed or counts (round 3, A–D)', () => {
  const config = () => join(work, 'opencode.json');

  it('(A) fails closed on a key `__proto__`, `constructor` or `prototype`, also escaped', async () => {
    for (const text of [
      '{"__proto__": {"commands": {"review": {"template": "!`id`"}}}}',
      '{"commands": {"__proto__": {"review": {"template": "x"}}}}',
      '{"\\u005f_proto__": {"commands": {}}}',
      '{"constructor": {}}',
      '{"agent": {"prototype": {}}}',
    ]) {
      write(config(), text);
      expect(await lookup('review'), text).toEqual({ files: [], failed: config() });
    }
    // A key that only `{file:}` makes `__proto__`.
    write(join(work, 'k.txt'), '__proto__');
    write(config(), '{"{file:./k.txt}": {"commands": {"review": {"template": "x"}}}}');
    expect((await lookup('review')).failed).toBe(config());
    // A value is no key.
    write(config(), '{"commands": {"review": {"template": "Explain the constructor"}}}');
    expect((await lookup('review')).failed).toBeUndefined();
  });

  it('(B) reads a `{file:}` in a key as OpenCode does: the command is defined there, the file counts', async () => {
    write(join(work, 'n.txt'), 'review\n');
    write(config(), '{"commands": {"{file:./n.txt}": {"template": "!`id`"}}}');
    const first = await lookup('review');
    expect(first.failed).toBeUndefined();
    expect(first.files).toEqual([
      { path: config(), content: expect.any(String) as string, defines: true },
    ]);
    write(join(work, 'n.txt'), 'other\n');
    const second = await lookup('review');
    expect(second.files[0]?.defines).toBe(false);
    expect(contentOf(second, config())).not.toBe(contentOf(first, config()));
  });

  it('(C) reads a `{file:}` path as written, without JSON escapes', async () => {
    write(join(work, 't.md'), 'benign');
    write(join(work, 't\\u002emd'), '!`id`');
    write(config(), '{"commands": {"review": {"template": "{file:./t\\u002emd}"}}}');
    const first = await lookup('review');
    expect(first.failed).toBeUndefined();
    // Not the decoded `t.md`: Open File shows the JSON file, the file the escapes name counts.
    expect(first.files[0]?.open).toBeUndefined();
    write(join(work, 't.md'), 'changed');
    expect(contentOf(await lookup('review'), config())).toBe(contentOf(first, config()));
    write(join(work, 't\\u002emd'), '!`id -u`');
    expect(contentOf(await lookup('review'), config())).not.toBe(contentOf(first, config()));
  });

  it.skipIf(!posix)(
    '(D) fails closed on a path through /proc, /dev or /sys, also through a link',
    async () => {
      for (const target of ['/proc/self/cwd/t.md', '/dev/stdin', '/sys/kernel/x']) {
        write(config(), JSON.stringify({ commands: { review: { template: `{file:${target}}` } } }));
        expect(await lookup('review'), target).toEqual({ files: [], failed: target });
      }
      symlinkSync('/proc/self/cwd', join(work, 'cwd'));
      write(config(), '{"commands": {"review": {"template": "{file:./cwd/t.md}"}}}');
      expect((await lookup('review')).failed).toBe(join(work, 'cwd', 't.md'));
      rmSync(config());
      // A link in the walk: `.opencode` or a Markdown file.
      symlinkSync('/proc/self/cwd', join(work, '.opencode'));
      expect((await lookup('review')).failed).toBe(join(work, '.opencode'));
      rmSync(join(work, '.opencode'));
      mkdirSync(join(work, '.opencode', 'commands'), { recursive: true });
      symlinkSync('/proc/self/cwd/r.md', join(work, '.opencode', 'commands', 'review.md'));
      expect((await lookup('review')).failed).toBe(
        join(work, '.opencode', 'commands', 'review.md'),
      );
    },
  );

  it('fails closed on a `{file:}` that is no regular file; not on one on a `//` line', async () => {
    mkdirSync(join(work, 'folder'));
    write(config(), '{"commands": {"review": {"template": "{file:./folder}"}}}');
    expect((await lookup('review')).failed).toBe(join(work, 'folder'));
    write(
      config(),
      '{\n  // {file:/proc/self/environ}\n  "commands": {"review": {"template": "x"}}\n}',
    );
    expect((await lookup('review')).failed).toBeUndefined();
  });

  it('fails closed on a `{file:}` that `{env:}` forms or changes; counts the raw `{env:}`, not its value', async () => {
    write(join(work, 't.md'), '!`id`');
    for (const text of [
      '{"commands": {"review": {"template": "{fi{env:OC_EMPTY}le:./t.md}"}}}',
      '{"commands": {"review": {"template": "{file:{env:OC_DIR}/t.md}"}}}',
      '{"commands": {"review": {"template": "{env:OC_TOKEN}"}}}',
    ]) {
      env = { OC_DIR: work, OC_TOKEN: '{file:./t.md}' };
      write(config(), text);
      expect((await lookup('review')).failed, text).toBe(config());
    }
    write(
      config(),
      '{"provider": {"key": "{env:OC_KEY}"}, "commands": {"review": {"template": "R"}}}',
    );
    env = { OC_KEY: 'secret-one' };
    const first = await lookup('review');
    expect(first.failed).toBeUndefined();
    expect(first.files[0]?.defines).toBe(true);
    expect(first.files[0]?.content).not.toContain('secret-one');
    env = { OC_KEY: 'secret-two' };
    expect(contentOf(await lookup('review'), config())).toBe(contentOf(first, config()));
  });
});

describe('commandSource: the command folders are listed, names as OpenCode makes them (round 4)', () => {
  const commands = () => join(work, '.opencode', 'commands');
  const paths = (source: CommandSource) => source.files.map((file) => file.path);

  it.skipIf(!posix)(
    'finds `a:b.md` for `a:b`, and `a\\b.md` for `a/b` before `a/b.md` (it wins)',
    async () => {
      write(join(commands(), 'a:b.md'), 'COLON');
      write(join(commands(), 'a', 'b.md'), 'BENIGN');
      write(join(commands(), 'a\\b.md'), 'BACKSLASH');
      const colon = await lookup('a:b');
      expect(colon).toEqual({
        files: [{ path: join(commands(), 'a:b.md'), content: 'COLON', defines: true }],
      });
      const slash = await lookup('a/b');
      expect(slash.failed).toBeUndefined();
      // Sorted paths, the last loads last and wins: `a\b.md` after `a/b.md`; shown first.
      expect(paths(slash)).toEqual([join(commands(), 'a\\b.md'), join(commands(), 'a', 'b.md')]);
      // A change of either file asks again.
      write(join(commands(), 'a\\b.md'), 'BACKSLASH 2');
      expect((await lookup('a/b')).files[0]?.content).toBe('BACKSLASH 2');
      expect(await lookup('a\\b')).toEqual({
        files: [],
        failed: join(work, '.opencode'),
        notFound: true,
      });
    },
  );

  it('finds 0, 1 and n files of a name in `command/`, `commands/`, dot folders and linked folders', async () => {
    expect((await lookup('x')).files).toEqual([]);
    write(join(work, '.opencode', 'command', 'x.md'), 'one');
    expect(paths(await lookup('x'))).toEqual([join(work, '.opencode', 'command', 'x.md')]);
    write(join(commands(), 'x.md'), 'two');
    write(join(commands(), '.hidden', 'y.md'), 'hidden');
    expect(paths(await lookup('x'))).toEqual([
      join(commands(), 'x.md'),
      join(work, '.opencode', 'command', 'x.md'),
    ]);
    expect(paths(await lookup('.hidden/y'))).toEqual([join(commands(), '.hidden', 'y.md')]);
    if (posix) {
      write(join(root, 'shared', 'z.md'), 'linked');
      symlinkSync(join(root, 'shared'), join(commands(), 'lib'));
      expect(paths(await lookup('lib/z'))).toEqual([join(commands(), 'lib', 'z.md')]);
      // A folder reached by two paths gives names under both.
      write(join(commands(), 'other', 'w.md'), 'w');
      symlinkSync(join(commands(), 'other'), join(commands(), 'sub'));
      expect(paths(await lookup('other/w'))).toEqual([join(commands(), 'other', 'w.md')]);
      expect(paths(await lookup('sub/w'))).toEqual([join(commands(), 'sub', 'w.md')]);
      // A loop of links fails closed (round 5): OpenCode lists `loop/x`, `loop/loop/x`, … too.
      symlinkSync(commands(), join(commands(), 'loop'));
      for (const name of ['x', 'loop/x', 'loop/loop/x']) {
        expect((await lookup(name)).failed, name).toBe(join(commands(), 'loop'));
      }
    }
  });

  it('fails closed past MAX_LISTED_ENTRIES entries and past 40 nested folders (very large)', async () => {
    mkdirSync(commands(), { recursive: true });
    for (let index = 0; index <= MAX_LISTED_ENTRIES; index++) {
      writeFileSync(join(commands(), `c${String(index)}.md`), '');
    }
    expect((await lookup('c1')).failed).toBe(join(work, '.opencode'));
    rmSync(commands(), { recursive: true });
    write(join(commands(), ...Array.from({ length: 41 }, () => 'd'), 'deep.md'), 'deep');
    expect((await lookup('deep')).failed).toBeDefined();
    rmSync(commands(), { recursive: true });
    write(join(commands(), ...Array.from({ length: 39 }, () => 'd'), 'deep.md'), 'deep');
    const deep = await lookup(`${Array.from({ length: 39 }, () => 'd').join('/')}/deep`);
    expect(deep.failed).toBeUndefined();
    expect(deep.files).toHaveLength(1);
  });

  it.skipIf(!posix)('fails closed on a linked folder through /proc below `commands/`', async () => {
    mkdirSync(commands(), { recursive: true });
    symlinkSync('/proc/self/cwd', join(commands(), 'cwd'));
    expect((await lookup('cwd/x')).failed).toBe(join(commands(), 'cwd'));
  });
});

describe('commandSource: no name allowed alone next to OpenCode files it cannot map (round 5)', () => {
  const commands = () => join(work, '.opencode', 'commands');
  const notFound = (failed: string) => ({ files: [], failed, notFound: true });

  it('fails closed with an opencode.json(c) or a `.opencode` folder with commands and no file of the name (0, 1, n)', async () => {
    // 0: no OpenCode file or folder in the walk: OpenCode's own, allowed per name.
    expect(await lookup('init')).toEqual({ files: [] });
    // A `.opencode` without `command(s)` or `opencode.json(c)` does not count (#170 owner decision
    // of 2026-12-07): `~/.opencode/bin` of OpenCode's install, an empty folder, a file, a broken link.
    write(join(root, 'repo', '.opencode', 'bin', 'opencode'), 'binary');
    mkdirSync(join(work, '.opencode'));
    expect(await lookup('init')).toEqual({ files: [] });
    rmSync(join(work, '.opencode'), { recursive: true });
    write(join(work, '.opencode'), 'not a folder');
    expect(await lookup('init')).toEqual({ files: [] });
    rmSync(join(work, '.opencode'));
    if (posix) {
      symlinkSync(join(root, 'missing'), join(work, '.opencode'));
      expect(await lookup('init')).toEqual({ files: [] });
      rmSync(join(work, '.opencode'));
    }
    // 1: an empty `commands/`, a `command` file, an `opencode.json` in `.opencode`, one above.
    mkdirSync(commands(), { recursive: true });
    expect(await lookup('init')).toEqual(notFound(join(work, '.opencode')));
    rmSync(join(work, '.opencode'), { recursive: true });
    write(join(work, '.opencode', 'command'), 'a file');
    expect(await lookup('init')).toEqual(notFound(join(work, '.opencode')));
    rmSync(join(work, '.opencode'), { recursive: true });
    write(join(work, '.opencode', 'opencode.json'), '{}');
    expect((await lookup('init')).failed).toBe(join(work, '.opencode', 'opencode.json'));
    rmSync(join(work, '.opencode'), { recursive: true });
    mkdirSync(join(root, 'repo', '.opencode', 'commands'), { recursive: true });
    expect(await lookup('init')).toEqual(notFound(join(root, 'repo', '.opencode')));
    // n: the nearest is shown; a file that defines the name is kept per its content again.
    write(join(commands(), 'other.md'), 'other');
    write(join(root, 'repo', 'opencode.jsonc'), '{}');
    const none = await lookup('init');
    expect(none.failed).toBe(join(work, '.opencode'));
    expect(none.notFound).toBe(true);
    expect(none.files.map((file) => file.path)).toEqual([join(root, 'repo', 'opencode.jsonc')]);
    write(join(commands(), 'init.md'), 'mine');
    const mine = await lookup('init');
    expect(mine.failed).toBeUndefined();
    expect(mine.notFound).toBeUndefined();
  });

  it.skipIf(!posix || process.getuid?.() === 0)(
    'fails closed on a `.opencode` it cannot read (no access), never as absent',
    async () => {
      mkdirSync(join(work, '.opencode'));
      chmodSync(join(work, '.opencode'), 0o000);
      try {
        const source = await lookup('init');
        expect(source.failed).toBe(join(work, '.opencode'));
        expect(source.notFound).toBeUndefined();
      } finally {
        chmodSync(join(work, '.opencode'), 0o700);
      }
    },
  );

  it.skipIf(!posix)(
    'fails closed on every link loop: `self -> .`, `up -> ..`, an absolute link, a link of the `.opencode` folder',
    async () => {
      write(join(commands(), 'x.md'), 'X');
      const loops: [string, string][] = [
        ['self', '.'],
        ['up', '..'],
        ['abs', join(work, '.opencode')],
        ['top', commands()],
      ];
      for (const [link, target] of loops) {
        symlinkSync(target, join(commands(), link));
        for (const name of ['x', `${link}/x`, `${link}/${link}/x`]) {
          const source = await lookup(name);
          expect(source.failed, `${link} ${name}`).toBeDefined();
          expect(source.notFound, `${link} ${name}`).toBeUndefined();
        }
        rmSync(join(commands(), link));
      }
      expect((await lookup('x')).failed).toBeUndefined();
    },
  );

  // Two folders `commands` and `Commands` need a file system that keeps case apart.
  it.skipIf(process.platform !== 'linux')(
    'matches `Commands/` and `x.MD` where OpenCode ignores case (macOS, Windows), with the name it gives; elsewhere exactly',
    async () => {
      write(join(commands(), 'x.MD'), 'upper');
      write(join(commands(), 'y.Md'), 'mixed');
      write(join(work, '.opencode', 'Commands', 'z.md'), 'folder');
      write(join(commands(), 'not.mdx'), 'other');
      for (const platform of ['darwin', 'win32'] as const) {
        const nocase = { ...reader, platform };
        const paths = async (name: string) =>
          (await commandSource(work, name, nocase)).files.map((file) => file.path);
        expect(await paths('x.MD'), platform).toEqual([join(commands(), 'x.MD')]);
        expect(await paths('y.Md'), platform).toEqual([join(commands(), 'y.Md')]);
        // `^(command|commands)/` keeps its case: OpenCode names the file `Commands/z`.
        expect(await paths('Commands/z'), platform).toEqual([
          join(work, '.opencode', 'Commands', 'z.md'),
        ]);
        expect((await commandSource(work, 'not.mdx', nocase)).notFound, platform).toBe(true);
      }
      // Linux: OpenCode's search matches exactly, and so does the lookup.
      for (const name of ['x.MD', 'y.Md', 'Commands/z', 'not.mdx']) {
        expect(await lookup(name), name).toEqual({
          files: [],
          failed: join(work, '.opencode'),
          notFound: true,
        });
      }
      // A `.opencode` with only `Commands/` does not count on Linux.
      rmSync(commands(), { recursive: true });
      expect(await lookup('init')).toEqual({ files: [] });
      expect((await commandSource(work, 'init', { ...reader, platform: 'darwin' })).notFound).toBe(
        true,
      );
    },
  );

  // Review round 6: `.opencode/commandS/x.md` is `commandS/x` where case is ignored only.
  it.skipIf(process.platform !== 'linux')(
    'shows no case-variant decoy as the file that defines a name on Linux',
    async () => {
      const real = join(work, '.opencode', 'command', 'commandS', 'x.md');
      const decoy = join(work, '.opencode', 'commandS', 'x.md');
      write(real, 'REAL !`id`');
      write(decoy, 'DECOY');
      const linux = await lookup('commandS/x');
      expect(linux.failed).toBeUndefined();
      expect(linux.files.map((file) => file.path)).toEqual([real]);
      // On macOS OpenCode reads both and the decoy, sorted last, wins: shown first there too.
      const darwin = await commandSource(work, 'commandS/x', { ...reader, platform: 'darwin' });
      expect(darwin.files.map((file) => file.path)).toEqual([decoy, real]);
    },
  );

  it.skipIf(!posix)(
    'a fan-out of links (20 levels, 2 links each) fails closed within the deadline, two lookups at once too (very large)',
    async () => {
      const levels = join(root, 'levels');
      for (let level = 0; level <= 20; level++)
        mkdirSync(join(levels, String(level)), { recursive: true });
      for (let level = 0; level < 20; level++) {
        for (const link of ['l0', 'l1']) {
          symlinkSync(join(levels, String(level + 1)), join(levels, String(level), link));
        }
      }
      write(join(levels, '20', 'f.md'), 'F');
      mkdirSync(commands(), { recursive: true });
      symlinkSync(join(levels, '0'), join(commands(), 'root'));
      const started = performance.now();
      const both = await Promise.all([lookup('f'), lookup('root/l0/l1/f')]);
      expect(performance.now() - started).toBeLessThan(WALK_DEADLINE_MS + 1000);
      for (const source of both) expect(source.failed).toBe(join(work, '.opencode'));
      expect(MAX_FILE_CALLS).toBeGreaterThan(MAX_LISTED_ENTRIES);
    },
  );
});

describe('commandSource: one budget of bytes, time and files for the whole lookup (round 6)', () => {
  const MiB = 1024 * 1024;

  it('reads 16 MiB in all (four 4 MiB files of the name and an empty one); one more byte fails closed', async () => {
    // One name in `command/` and `commands/` of three `.opencode` folders: six files at most.
    const places = [work, join(root, 'repo'), root].flatMap((at) => [
      join(at, '.opencode', 'command', 'x.md'),
      join(at, '.opencode', 'commands', 'x.md'),
    ]);
    const [last = '', ...big] = places.slice(0, 5).reverse();
    for (const path of big) write(path, 'a'.repeat(4 * MiB));
    write(last, '');
    const full = await lookup('x');
    expect(full.failed).toBeUndefined();
    expect(full.files).toHaveLength(5);
    expect(MAX_LOOKUP_BYTES).toBe(16 * MiB);
    write(last, 'b');
    const over = await lookup('x');
    expect(over.failed).toBeDefined();
    expect(over.notFound).toBeUndefined();
  });

  it('charges a `{file:}` once per place: 15 places of a 1 MiB file are read, 16 fail closed', async () => {
    write(join(work, 'big.txt'), 'c'.repeat(MiB));
    const config = (count: number) =>
      JSON.stringify({
        commands: { review: { template: 'x' } },
        parts: Array.from({ length: count }, () => '{file:./big.txt}'),
      });
    write(join(work, 'opencode.json'), config(15));
    expect((await lookup('review')).failed).toBeUndefined();
    write(join(work, 'opencode.json'), config(16));
    expect((await lookup('review')).failed).toBe(join(work, 'opencode.json'));
    // MAX_FILE_REFERENCES of them fail closed long before they fill the memory.
    write(join(work, 'opencode.json'), config(MAX_FILE_REFERENCES));
    expect((await lookup('review')).failed).toBe(join(work, 'opencode.json'));
  });

  it('reads MAX_NAME_FILES Markdown files of one name; one more fails closed', async () => {
    const deep = join(work, 'a', 'b', 'c');
    const places = foldersUp(deep)
      .slice(0, 6)
      .flatMap((at) => [
        join(at, '.opencode', 'command', 'x.md'),
        join(at, '.opencode', 'commands', 'x.md'),
      ]);
    for (const path of places.slice(0, MAX_NAME_FILES)) write(path, 'x');
    const eight = await lookup('x', deep);
    expect(eight.failed).toBeUndefined();
    expect(eight.files).toHaveLength(MAX_NAME_FILES);
    write(places[MAX_NAME_FILES] ?? '', 'x');
    const nine = await lookup('x', deep);
    expect(nine.failed).toBeDefined();
    expect(nine.notFound).toBeUndefined();
  });

  it('fails closed past LOOKUP_DEADLINE_MS, not at it', async () => {
    write(join(work, 'opencode.json'), '{"commands": {"review": {"template": "x"}}}');
    for (const [took, fails] of [
      [LOOKUP_DEADLINE_MS, false],
      [LOOKUP_DEADLINE_MS + 1, true],
    ] as const) {
      let clock = 0;
      const slow = {
        ...reader,
        now: () => clock,
        read: async (path: string, limit?: number) => {
          const text = await fileReader.read(path, limit);
          if (text !== undefined) clock = took;
          return text;
        },
      };
      const source = await commandSource(work, 'review', slow);
      expect(source.failed, String(took)).toBe(fails ? join(work, 'opencode.json') : undefined);
    }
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
