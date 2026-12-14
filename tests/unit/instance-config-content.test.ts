// The extension's OpenCode config layer (SPEC-CFG-01, SPEC-INST-03; FR-CFG-09, FR-CHAT-16.2) and the
// pre-spawn read of the user's config files (P1, P4, P5 of #389).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  configContent,
  describeTodo,
  effectiveConfig,
  type FilesTodo,
  parseJsonc,
  startLayer,
  todoSource,
  userConfigFiles,
  userContentOf,
} from '../../src/instance/configContent';
import { MAX_CONFIG_FILE_BYTES, readUserConfig } from '../../src/instance/configFiles';
import { instanceEnvironment } from '../../src/instance/process';

const OURS = '/storage/instructions/combined.md';

describe('parseJsonc (P1, P4)', () => {
  it('reads JSON, comments, trailing commas and a byte order mark; not inside strings', () => {
    expect(parseJsonc('{"a": 1}')).toEqual({ a: 1 });
    expect(
      parseJsonc(
        '\uFEFF{\n  // a comment\n  "a": [1, 2,], /* block */\n  "b": {"c": "x // y /* z */,}",},\n}',
      ),
    ).toEqual({ a: [1, 2], b: { c: 'x // y /* z */,}' } });
    expect(parseJsonc('{"s": "a \\" quote, }"}')).toEqual({ s: 'a " quote, }' });
  });

  it('undefined for what does not parse: empty, not JSON, an open string or comment', () => {
    for (const text of ['', 'not json', '{"a": ', '{"a": "open', '{"a": 1 /* open', ',']) {
      expect(parseJsonc(text), text).toBeUndefined();
    }
  });
});

describe('userContentOf (P4)', () => {
  it('none when unset, empty or white space: OpenCode drops those', () => {
    expect(userContentOf(undefined)).toEqual({ kind: 'none' });
    expect(userContentOf('')).toEqual({ kind: 'none' });
    expect(userContentOf('  \n')).toEqual({ kind: 'none' });
  });

  it('an object as JSON or JSONC', () => {
    expect(userContentOf('{"model": "a/b"}')).toEqual({ kind: 'object', value: { model: 'a/b' } });
    expect(userContentOf('{\n // mine\n "model": "a/b",\n}')).toEqual({
      kind: 'object',
      value: { model: 'a/b' },
    });
  });

  it('invalid for anything that is no JSON object: not JSON, an array, null, a number, a string, true', () => {
    for (const raw of ['not json', '[]', '[{"a":1}]', 'null', '42', '"text"', 'true']) {
      expect(userContentOf(raw), raw).toEqual({ kind: 'invalid' });
    }
  });
});

describe('configContent (SPEC-CFG-01, F1)', () => {
  it('no user value: only our keys', () => {
    const built = configContent({ instructions: OURS, todo: true }, { kind: 'none' });
    expect(JSON.parse(built.value ?? '')).toEqual({
      instructions: [OURS],
      experimental: { todo: true },
    });
    expect(built).toMatchObject({ instructions: true, todo: true });
    expect(built.problem).toBeUndefined();
  });

  it("nothing of ours (the write failed, the todo key is the user's): the variable is left alone", () => {
    expect(configContent({ todo: false }, { kind: 'none' })).toEqual({
      value: undefined,
      instructions: false,
      todo: false,
    });
  });

  it('FR-CFG-09: a user value with `instructions` and other keys keeps all of them; ours is added last, once', () => {
    const user = userContentOf(
      '{"instructions": ["mine.md", "b.md"], "model": "p/m", "experimental": {"other": 1}, "agent": {"x": {}}}',
    );
    const built = configContent({ instructions: OURS, todo: true }, user);
    expect(JSON.parse(built.value ?? '')).toEqual({
      instructions: ['mine.md', 'b.md', OURS],
      model: 'p/m',
      experimental: { other: 1, todo: true },
      agent: { x: {} },
    });
    // Ours named already: not twice.
    const again = configContent(
      { instructions: OURS, todo: false },
      userContentOf(JSON.stringify({ instructions: [OURS] })),
    );
    expect(JSON.parse(again.value ?? '')).toEqual({ instructions: [OURS] });
  });

  it('a user JSONC value (a comment, a trailing comma) is merged as its object', () => {
    const built = configContent(
      { instructions: OURS, todo: false },
      userContentOf('{\n  // mine\n  "share": "disabled",\n}'),
    );
    expect(JSON.parse(built.value ?? '')).toEqual({ share: 'disabled', instructions: [OURS] });
  });

  it('P5: a user value that sets `experimental.todo: false` keeps it; ours never adds `true`', () => {
    const built = configContent(
      { instructions: OURS, todo: true },
      userContentOf('{"experimental": {"todo": false}}'),
    );
    expect(JSON.parse(built.value ?? '')).toEqual({
      experimental: { todo: false },
      instructions: [OURS],
    });
    expect(built.todo).toBe(false);
  });

  it('F1: a user value that is no JSON object (not JSON, empty array, ...) is passed on unchanged, with a problem', () => {
    for (const raw of ['not json', '[]', 'null']) {
      const built = configContent({ instructions: OURS, todo: true }, userContentOf(raw));
      expect(built, raw).toEqual({
        value: undefined,
        instructions: false,
        todo: false,
        problem: 'userContentInvalid',
      });
      // undefined leaves the variable of the extension host: the user's value as it was.
      const env = instanceEnvironment(
        { OPENCODE_CONFIG_CONTENT: raw },
        { password: 'p', db: 'd', logLevel: 'INFO', configContent: built.value },
      );
      expect(env.OPENCODE_CONFIG_CONTENT).toBe(raw);
    }
  });

  it('a user `instructions` that is no list: theirs stays, ours is left out, with a problem', () => {
    const built = configContent(
      { instructions: OURS, todo: true },
      userContentOf('{"instructions": "mine.md"}'),
    );
    expect(JSON.parse(built.value ?? '')).toEqual({
      instructions: 'mine.md',
      experimental: { todo: true },
    });
    expect(built).toMatchObject({ instructions: false, problem: 'userInstructionsNotList' });
  });

  it('a user `experimental` that is no object: left as it is, no todo', () => {
    const built = configContent({ todo: true }, userContentOf('{"experimental": 1}'));
    expect(built).toEqual({ value: undefined, instructions: false, todo: false });
  });

  it('the environment of the spawn: ours replaces the variable; never OPENCODE_FLAGS', () => {
    const built = configContent({ instructions: OURS, todo: true }, { kind: 'none' });
    const env = instanceEnvironment(
      { PATH: '/bin' },
      { password: 'p', db: 'd', logLevel: 'INFO', configContent: built.value },
    );
    expect(env.OPENCODE_CONFIG_CONTENT).toBe(built.value);
    expect(env.OPENCODE_FLAGS).toBeUndefined();
    expect(
      instanceEnvironment({ PATH: '/bin' }, { password: 'p', db: 'd', logLevel: 'INFO' })
        .OPENCODE_CONFIG_CONTENT,
    ).toBeUndefined();
  });
});

describe('userConfigFiles (P1)', () => {
  const home = join(parse(process.cwd()).root, 'home', 'me');
  const folder = join(parse(process.cwd()).root, 'work', 'repo', 'pkg');
  const root = parse(folder).root;

  it("the global files, every folder above from the root down, then the folder's four", () => {
    expect(userConfigFiles({}, folder, home)).toEqual([
      join(home, '.config', 'opencode', 'opencode.json'),
      join(home, '.config', 'opencode', 'opencode.jsonc'),
      join(root, 'opencode.json'),
      join(root, 'work', 'opencode.json'),
      join(root, 'work', 'repo', 'opencode.json'),
      join(folder, 'opencode.json'),
      join(folder, 'opencode.jsonc'),
      join(folder, '.opencode', 'opencode.json'),
      join(folder, '.opencode', 'opencode.jsonc'),
    ]);
  });

  it('XDG_CONFIG_HOME, then OPENCODE_CONFIG_DIR replaces the global folder; OPENCODE_CONFIG after the global files', () => {
    const xdg = join(root, 'xdg');
    expect(userConfigFiles({ XDG_CONFIG_HOME: xdg }, folder, home).slice(0, 2)).toEqual([
      join(xdg, 'opencode', 'opencode.json'),
      join(xdg, 'opencode', 'opencode.jsonc'),
    ]);
    const dir = join(root, 'cfg');
    const custom = join(root, 'custom.jsonc');
    expect(
      userConfigFiles(
        { XDG_CONFIG_HOME: xdg, OPENCODE_CONFIG_DIR: dir, OPENCODE_CONFIG: custom },
        folder,
        home,
      ).slice(0, 3),
    ).toEqual([join(dir, 'opencode.json'), join(dir, 'opencode.jsonc'), custom]);
    // Empty values are not set.
    expect(userConfigFiles({ OPENCODE_CONFIG_DIR: '', OPENCODE_CONFIG: '' }, folder, home)).toEqual(
      userConfigFiles({}, folder, home),
    );
  });

  it('a session folder that is the root has no folder above; one below the root has the root', () => {
    expect(userConfigFiles({}, root, home)).toHaveLength(2 + 4);
    expect(userConfigFiles({}, join(root, 'w'), home)).toContain(join(root, 'opencode.json'));
  });
});

describe('readUserConfig (SPEC-CFG-01, P5)', () => {
  let box: string;
  let home: string;
  let work: string;

  beforeEach(() => {
    box = realpathSync(mkdtempSync(join(tmpdir(), 'config-read-')));
    home = join(box, 'home');
    work = join(box, 'a', 'repo');
    mkdirSync(work, { recursive: true });
  });

  afterEach(() => {
    rmSync(box, { recursive: true, force: true });
  });

  const write = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };

  /** Every file of P1's list for this sandbox, by name. */
  const places = () => ({
    'global opencode.json': join(home, '.config', 'opencode', 'opencode.json'),
    'global opencode.jsonc': join(home, '.config', 'opencode', 'opencode.jsonc'),
    OPENCODE_CONFIG: join(box, 'custom.json'),
    'a folder above': join(box, 'a', 'opencode.json'),
    'opencode.json': join(work, 'opencode.json'),
    'opencode.jsonc': join(work, 'opencode.jsonc'),
    '.opencode/opencode.json': join(work, '.opencode', 'opencode.json'),
    '.opencode/opencode.jsonc': join(work, '.opencode', 'opencode.jsonc'),
  });
  const env = () => ({ OPENCODE_CONFIG: join(box, 'custom.json') });
  const rankOf = (path: string) => userConfigFiles(env(), work, home).indexOf(path);

  it('none of the files: the key is set by nobody', async () => {
    const read = await readUserConfig(env(), work, home);
    expect(read.set).toBeUndefined();
    expect(read.unknown).toEqual([]);
    expect(read.parsed).toBe(0);
  });

  it.each([false, true])(
    'experimental.todo %s in each file of the list is found, as JSONC',
    async (value) => {
      for (const [name, path] of Object.entries(places())) {
        write(path, `{\n  // ${name}\n  "experimental": {"todo": ${String(value)},},\n}`);
        const read = await readUserConfig(env(), work, home);
        expect(read.set, name).toMatchObject({ file: path, value });
        rmSync(path);
      }
    },
  );

  it('the highest file that sets the key wins, with its rank; a file that is not JSON is unknown', async () => {
    const all = places();
    write(all['global opencode.json'], '{"experimental": {"todo": true}}');
    write(all['.opencode/opencode.jsonc'], '{"experimental": {"todo": false}}');
    write(all['opencode.json'], '{ not json');
    const read = await readUserConfig(env(), work, home);
    expect(read.set).toEqual({
      file: all['.opencode/opencode.jsonc'],
      value: false,
      rank: rankOf(all['.opencode/opencode.jsonc']),
    });
    expect(read.unknown).toEqual([
      {
        file: all['opencode.json'],
        reason: 'not a JSON object this extension can read',
        rank: rankOf(all['opencode.json']),
      },
    ]);
    expect(read.parsed).toBe(2);
  });

  it('m3: a folder in place of a file, and a file above the size limit, are unknown, not "not set"', async () => {
    const all = places();
    mkdirSync(all['opencode.json'], { recursive: true });
    write(
      all['opencode.jsonc'],
      `{"experimental": {"todo": false}, "x": "${'y'.repeat(MAX_CONFIG_FILE_BYTES)}"}`,
    );
    const read = await readUserConfig(env(), work, home);
    expect(read.set).toBeUndefined();
    expect(read.unknown).toEqual([
      {
        file: all['opencode.json'],
        reason: 'not a regular file',
        rank: rankOf(all['opencode.json']),
      },
      {
        file: all['opencode.jsonc'],
        reason: 'larger than 4 MiB',
        rank: rankOf(all['opencode.jsonc']),
      },
    ]);
  });

  it('the size limit: exactly 4 MiB is read, one byte more is unknown', async () => {
    const all = places();
    const head = '{"experimental": {"todo": false}, "x": "';
    const fill = (extra: number) =>
      `${head}${'y'.repeat(MAX_CONFIG_FILE_BYTES - head.length - 2 + extra)}"}`;
    write(all['opencode.json'], fill(0));
    expect((await readUserConfig(env(), work, home)).set?.value).toBe(false);
    write(all['opencode.json'], fill(1));
    const read = await readUserConfig(env(), work, home);
    expect(read.set).toBeUndefined();
    expect(read.unknown.map((each) => each.reason)).toEqual(['larger than 4 MiB']);
  });

  it('m2: a relative OPENCODE_CONFIG is read against the session folder (the cwd of the instance)', async () => {
    write(join(work, 'custom-rel.jsonc'), '{"experimental": {"todo": false}}');
    const read = await readUserConfig({ OPENCODE_CONFIG: 'custom-rel.jsonc' }, work, home);
    expect(read.set).toMatchObject({ file: join(work, 'custom-rel.jsonc'), value: false });
  });

  it.skipIf(process.platform === 'win32')(
    'a symbolic link to a config file is read like OpenCode reads it',
    async () => {
      const target = join(box, 'target.json');
      write(target, '{"experimental": {"todo": false}}');
      symlinkSync(target, join(work, 'opencode.json'));
      expect((await readUserConfig(env(), work, home)).set?.value).toBe(false);
    },
  );
});

describe('effectiveConfig (SPEC-CFG-01: GET /api/config after the start)', () => {
  it('counts documents and instructions, finds ours, and takes the highest todo', () => {
    const body = [
      { type: 'directory', path: '/x' },
      {
        type: 'document',
        path: '/u.json',
        info: { instructions: ['a.md'], experimental: { todo: false } },
      },
      { type: 'document', info: { instructions: ['b.md', OURS], experimental: { todo: true } } },
    ];
    expect(effectiveConfig(body, OURS)).toEqual({
      documents: 2,
      instructions: 3,
      todo: true,
      ours: true,
    });
  });

  it('0 documents, and an answer that is no list', () => {
    expect(effectiveConfig([], OURS)).toEqual({
      documents: 0,
      instructions: 0,
      todo: undefined,
      ours: false,
    });
    expect(effectiveConfig({ error: 1 }, OURS)).toEqual({
      documents: 0,
      instructions: 0,
      todo: undefined,
      ours: false,
    });
  });
});

describe('startLayer (SPEC-CFG-01, FR-CHAT-16.2, F15: the one todo decision of host and contract tests)', () => {
  const none = { unknown: [] };
  const set = (value: unknown, rank: number) => ({ file: `/f${rank}.json`, value, rank });
  const unknown = (rank: number) => ({ file: `/u${rank}.json`, reason: 'no access', rank });

  it('no layer sets the key: ours turns the tool on, and the start must report true', () => {
    const layer = startLayer({ kind: 'none' }, none, OURS);
    expect(layer.source).toEqual({ kind: 'none' });
    expect(layer.built).toMatchObject({ instructions: true, todo: true });
    expect(layer).toMatchObject({ todoOn: true, expected: { check: true, value: true } });
    expect(describeTodo(layer)).toBe('on');
  });

  it("a file sets it: the user's value is kept, the tool runs only for true", () => {
    for (const value of [false, true]) {
      const layer = startLayer({ kind: 'none' }, { set: set(value, 3), unknown: [] }, OURS);
      expect(layer.source).toEqual({ kind: 'file', file: '/f3.json', value });
      expect(layer.built.todo).toBe(false);
      expect(JSON.parse(layer.built.value ?? '')).toEqual({ instructions: [OURS] });
      expect(layer).toMatchObject({ todoOn: value, expected: { check: true, value } });
      expect(describeTodo(layer)).toBe(`as /f3.json sets it (${String(value)})`);
    }
  });

  it('the content layer ranks above every file', () => {
    const layer = startLayer(
      userContentOf('{"experimental": {"todo": true}}'),
      { set: set(false, 9), unknown: [unknown(10)] },
      OURS,
    );
    expect(layer.source).toEqual({ kind: 'content', value: true });
    expect(layer).toMatchObject({ todoOn: true, expected: { check: true, value: true } });
    expect(describeTodo(layer)).toBe('as OPENCODE_CONFIG_CONTENT sets it (true)');
  });

  it('m3: a file that could not be read above the one that sets it (or with none): no todo key, nothing to check', () => {
    for (const [files, top] of [
      [{ unknown: [unknown(2)] }, '/u2.json'],
      [{ set: set(true, 1), unknown: [unknown(2)] }, '/u2.json'],
      [{ set: set(false, 1), unknown: [unknown(0), unknown(4)] }, '/u4.json'],
    ] as [FilesTodo, string][]) {
      const layer = startLayer({ kind: 'none' }, files, OURS);
      expect(layer.source).toMatchObject({ kind: 'unknown', file: top });
      expect(layer.built.todo).toBe(false);
      expect(JSON.parse(layer.built.value ?? '')).toEqual({ instructions: [OURS] });
      expect(layer).toMatchObject({ todoOn: false, expected: { check: false } });
      expect(describeTodo(layer)).toMatch(
        /^left to OpenCode: \/u\d\.json could not be read \(no access\)$/,
      );
    }
  });

  it('a file that sets it above a file that could not be read wins', () => {
    const layer = startLayer({ kind: 'none' }, { set: set(false, 5), unknown: [unknown(2)] }, OURS);
    expect(todoSource({ kind: 'none' }, { set: set(false, 5), unknown: [unknown(2)] })).toEqual({
      kind: 'file',
      file: '/f5.json',
      value: false,
    });
    expect(layer).toMatchObject({ todoOn: false, expected: { check: true, value: false } });
  });

  it('a user `experimental` that is no object gets no todo key: the tool stays off (F15)', () => {
    const layer = startLayer(userContentOf('{"experimental": true}'), none, OURS);
    expect(layer.source).toEqual({ kind: 'none' });
    expect(layer.built.todo).toBe(false);
    expect(layer.todoOn).toBe(false);
    expect(describeTodo(layer)).toBe('off');
  });

  it('the write failed (no instructions): the todo decision stands alone', () => {
    const layer = startLayer({ kind: 'none' }, none, undefined);
    expect(layer.built).toMatchObject({ instructions: false, todo: true });
    expect(JSON.parse(layer.built.value ?? '')).toEqual({ experimental: { todo: true } });
  });
});
