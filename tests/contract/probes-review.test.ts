// Probes for the review feature of v0.5.0 (#225, part of #16): what the turn diff
// (`GET /api/session/{sessionID}/diff`), the revert routes (`POST …/revert/stage`, `…/revert/commit`,
// `DELETE …/revert`), `POST …/synthetic`, `filesystem.changed`, the edit tools' metadata and large
// `Session.metadata` writes do. The review manager, the diff engine, revert and discard
// (SPEC-CHG-01, -03, -05, -07) build on what these pin; docs/specs/changes-review.md ("Settled by
// the probes") names each result with its test. FR-CHG-01, -04, -05, -15.2, -18, -19, -20.
//
// OpenCode's snapshots run `git` and only work inside a Git repository, so every probe that needs
// a diff starts in a fresh repository and the tests need `git` on PATH.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  cleanUp,
  createSession,
  eventsOf,
  type EventStream,
  eventually,
  executionEnd,
  type Instance,
  MODEL,
  prepare,
  prompt,
  PROVIDER,
  type Sandbox,
  sleep,
  startOpencode,
  typesOf,
} from './harness';
import {
  afterTool,
  both,
  fromUser,
  type LoggedRequest,
  type MockLlm,
  notAfterTool,
  type ToolCall,
} from './mock-llm';
import { STAGE_RESTORE, slowGit } from './slow-git';
import { TARGETS } from './versions';
import { MAX_SSE_BYTES, SseLimitError, SseParser } from '../../src/api/sse';

beforeAll(() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    throw new Error('the review probes need git on PATH: OpenCode snapshots run git');
  }
});

afterEach(cleanUp);

/** Runs git in `cwd` as a fixed author, without the user's or system's config. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Contract', '-c', 'user.email=contract@example.invalid', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      maxBuffer: 64 * 1024 * 1024,
    },
  );
}

/** A Git repository in `dir` with `files` committed. */
function repo(dir: string, files: Record<string, string | Buffer>): void {
  git(dir, 'init', '-q', '-b', 'main');
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
}

/** The model calls `calls` on `marker`, then answers "Done." after the tool results. */
function toolTurn(mock: MockLlm, marker: string, calls: ToolCall[]): void {
  mock.script(
    { kind: 'tools', when: both(fromUser(marker), notAfterTool), calls },
    { kind: 'text', when: both(fromUser(marker), afterTool), text: 'Done.' },
  );
}

const waitIdle = async (instance: Instance, id: string) =>
  expect((await instance.api('POST', `/api/experimental/session/${id}/wait`)).status).toBe(204);

/** Sends a prompt, waits until its execution ended and the session is idle; the user message ID. */
async function send(
  instance: Instance,
  stream: EventStream,
  id: string,
  text: string,
): Promise<string> {
  const from = stream.mark();
  const item = await prompt(instance, id, { text });
  expect((await executionEnd(stream, id, { from })).type).toBe('session.execution.succeeded');
  await waitIdle(instance, id);
  return item.id as string;
}

/** `GET /api/session/{id}/diff` with the query as given (values are not encoded). */
async function diffOf(instance: Instance, id: string, query = '') {
  return instance.api('GET', `/api/session/${id}/diff${query}`);
}

/** The diff's entries; fails on any other status. */
async function changes(instance: Instance, id: string, query = ''): Promise<any[]> {
  const result = await diffOf(instance, id, query);
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return result.body.data as any[];
}

const names = (entries: any[]) => entries.map((entry) => entry.file as string);

/** The session's messages, oldest first. */
async function messages(instance: Instance, id: string): Promise<any[]> {
  const result = await instance.api('GET', `/api/session/${id}/message?limit=200`);
  expect(result.status).toBe(200);
  return (result.body.data as any[]).toReversed();
}

const ids = async (instance: Instance, id: string, type: string) =>
  (await messages(instance, id)).filter((m) => m.type === type).map((m) => m.id as string);

/** The tool parts of the session, oldest first. */
const toolParts = async (instance: Instance, id: string) =>
  (await messages(instance, id)).flatMap((m) =>
    ((m.content ?? []) as any[]).filter((part) => part.type === 'tool'),
  );

/** A file's text, or null if there is none. */
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : null);

/** The changed lines and context lines of a git patch (no headers). */
const body = (patch: string) =>
  patch
    .split('\n')
    .slice(patch.split('\n').findIndex((line) => line.startsWith('@@')) + 1)
    .filter((line) => /^[ +-]/.test(line));

const hunks = (patch: string) => patch.split('\n').filter((line) => line.startsWith('@@'));

/**
 * Both sides of a one-hunk patch, as the diff engine (B1) rebuilds them from a full-file patch:
 * context lines on both sides, `-` before, `+` after, `\ No newline` takes the last line's newline.
 */
function sides(patch: string): { before: string; after: string } {
  let before = '';
  let after = '';
  let last = ' ';
  const lines = patch.split('\n');
  for (const line of lines.slice(lines.findIndex((entry) => entry.startsWith('@@')) + 1)) {
    const mark = line[0];
    const text = `${line.slice(1)}\n`;
    if (mark === ' ' || mark === '-') before += text;
    if (mark === ' ' || mark === '+') after += text;
    if (mark === '\\') {
      if (last !== '+') before = before.slice(0, -1);
      if (last !== '-') after = after.slice(0, -1);
    }
    if (mark === ' ' || mark === '-' || mark === '+') last = mark;
  }
  return { before, after };
}

/** The placeholder OpenCode sends for a file whose patch did not fit in the 10 MB output cap. */
const placeholder = (file: string) =>
  `Index: ${file}\n${'='.repeat(67)}\n--- ${file}\t\n+++ ${file}\t\n`;

/** The paths in the `files` of the session's `session.step.ended` events from `from` on. */
const stepFiles = (stream: EventStream, id: string, from: number) =>
  eventsOf(stream, id, from)
    .filter((event) => event.type === 'session.step.ended')
    .flatMap((event) => (event.data.files ?? []) as string[]);

/** A model ID that gets the `patch` tool instead of `edit` and `write` (`gpt-`, not 4, not oss). */
const PATCH_MODEL = 'gpt-5-mock';

/** Adds PATCH_MODEL to the mock provider of the user config and makes it the default. */
function usePatchModel(sandbox: Sandbox): void {
  const file = join(sandbox.config, 'opencode', 'opencode.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.providers[PROVIDER].models[PATCH_MODEL] = config.providers[PROVIDER].models[MODEL];
  config.model = `${PROVIDER}/${PATCH_MODEL}`;
  writeFileSync(file, JSON.stringify(config, null, 2));
}

const subagentCall = (task: string): ToolCall => ({
  name: 'subagent',
  args: { agent: 'general', description: 'Child task', prompt: task },
});

/** The texts of a model request's messages, as `role: text`. */
const transcript = (request: LoggedRequest | undefined) =>
  (request?.body.messages ?? []).map(
    (message) =>
      `${message.role}: ${typeof message.content === 'string' ? message.content : JSON.stringify(message.content)}`,
  );

describe.each(TARGETS)('OpenCode $version', ({ binary }) => {
  // ---------------------------------------------------------------------------------------------
  // P1: the turn diff
  // ---------------------------------------------------------------------------------------------

  it('P1 (SPEC-CHG-01): a turn diff lists the 0, 1, 3 or 1,000 files a turn changed by write, edit and shell, sorted by path, as {file, status, additions, deletions, patch} with a git patch and no `more`; step.ended.files and Assistant.snapshot.files name the same paths; a rename is a delete plus an add', async () => {
    const { mock, sandbox } = await prepare();
    repo(sandbox.work, { 'a.txt': 'alpha\n', 'b.txt': 'bravo\n', 'c.txt': 'charlie\n' });
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;

    /** Runs a turn; checks the step and snapshot files against its diff; returns the diff. */
    const turn = async (marker: string, calls: ToolCall[]) => {
      if (calls.length > 0) toolTurn(mock, marker, calls);
      const from = stream.mark();
      const user = await send(instance, stream, id, marker);
      const diff = await changes(instance, id);
      const listed = names(diff);
      expect(listed).toEqual(listed.toSorted());
      expect(new Set(stepFiles(stream, id, from))).toEqual(new Set(listed));
      const all = await messages(instance, id);
      const answers = all
        .slice(all.findIndex((m) => m.id === user))
        .filter((m) => m.type === 'assistant');
      expect(new Set(answers.flatMap((m) => m.snapshot.files as string[]))).toEqual(
        new Set(listed),
      );
      for (const entry of diff) expect(entry).not.toHaveProperty('more');
      return diff;
    };

    // 0: a turn without tools.
    expect(await turn('ZERO', [])).toEqual([]);
    // 1: an edit.
    expect(
      await turn('ONE', [
        { name: 'edit', args: { path: 'a.txt', oldString: 'alpha', newString: 'beta' } },
      ]),
    ).toEqual([
      {
        file: 'a.txt',
        status: 'modified',
        additions: 1,
        deletions: 1,
        patch: expect.stringMatching(
          /^diff --git a\/a\.txt b\/a\.txt\nindex [0-9a-f]{7}\.\.[0-9a-f]{7} 100644\n--- a\/a\.txt\n\+\+\+ b\/a\.txt\n@@ -1 \+1 @@\n-alpha\n\+beta\n$/,
        ),
      },
    ]);
    // 3: a write, an edit and a shell removal.
    const three = await turn('THREE', [
      { name: 'write', args: { path: 'new.txt', content: 'new\n' } },
      { name: 'edit', args: { path: 'a.txt', oldString: 'beta', newString: 'gamma' } },
      { name: 'shell', args: { command: 'rm b.txt' } },
    ]);
    expect(
      three.map((entry) => [entry.file, entry.status, entry.additions, entry.deletions]),
    ).toEqual([
      ['a.txt', 'modified', 1, 1],
      ['b.txt', 'deleted', 0, 1],
      ['new.txt', 'added', 1, 0],
    ]);
    expect(three[1].patch).toMatch(
      /^diff --git a\/b\.txt b\/b\.txt\ndeleted file mode 100644\nindex [0-9a-f]{7}\.\.0{7}\n--- a\/b\.txt\n\+\+\+ \/dev\/null\n@@ -1 \+0,0 @@\n-bravo\n$/,
    );
    expect(three[2].patch).toMatch(
      /^diff --git a\/new\.txt b\/new\.txt\nnew file mode 100644\nindex 0{7}\.\.[0-9a-f]{7}\n--- \/dev\/null\n\+\+\+ b\/new\.txt\n@@ -0,0 \+1 @@\n\+new\n$/,
    );
    // A rename by the shell: no rename detection.
    const renamed = await turn('RENAME', [{ name: 'shell', args: { command: 'mv c.txt d.txt' } }]);
    expect(renamed.map((entry) => [entry.file, entry.status])).toEqual([
      ['c.txt', 'deleted'],
      ['d.txt', 'added'],
    ]);
    // 1,000 files by one shell call.
    const many = await turn('MANY', [
      {
        name: 'shell',
        args: { command: 'mkdir many && for i in $(seq 1 1000); do echo $i > many/f$i.txt; done' },
      },
    ]);
    expect(many).toHaveLength(1000);
    expect(names(many)).toEqual(
      Array.from({ length: 1000 }, (_, i) => `many/f${String(i + 1)}.txt`).toSorted(),
    );
    expect(many.every((entry) => entry.status === 'added' && entry.additions === 1)).toBe(true);
  }, 120_000);

  it('P1 (SPEC-CHG-01): `file` is the plain path; the patch header quotes it as git does (a quote C-quoted, a space followed by a tab, non-ASCII as is); the order is by byte', async () => {
    const { mock, sandbox } = await prepare();
    repo(sandbox.work, { 'keep.txt': 'keep\n' });
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    toolTurn(mock, 'NAMES', [
      {
        name: 'shell',
        args: {
          command:
            'mkdir -p dir/sub && for f in Z.txt b.txt "a b.txt" dir/sub/x.txt ä.txt \'q"t.txt\' a-b.txt A.txt dir.txt; do echo x > "$f"; done',
        },
      },
    ]);
    await send(instance, stream, id, 'NAMES');
    const diff = await changes(instance, id);
    expect(names(diff)).toEqual([
      'A.txt',
      'Z.txt',
      'a b.txt',
      'a-b.txt',
      'b.txt',
      'dir.txt',
      'dir/sub/x.txt',
      'q"t.txt',
      'ä.txt',
    ]);
    const patch = (file: string) => diff.find((entry) => entry.file === file)?.patch as string;
    expect(patch('a b.txt')).toMatch(
      /^diff --git a\/a b\.txt b\/a b\.txt\n[^]*\n\+\+\+ b\/a b\.txt\t\n/,
    );
    expect(patch('q"t.txt')).toMatch(
      /^diff --git "a\/q\\"t\.txt" "b\/q\\"t\.txt"\n[^]*\n\+\+\+ "b\/q\\"t\.txt"\n/,
    );
    expect(patch('ä.txt')).toMatch(/^diff --git a\/ä\.txt b\/ä\.txt\n[^]*\n\+\+\+ b\/ä\.txt\n/);
  });

  it('P1, P11: a model with the `patch` tool (an ID with "gpt-", not "gpt-4", not "oss") gets no edit or write tool; a patch call that updates, adds, deletes and moves files is a delete plus an add for the move in the turn diff, and its metadata.files has one jsdiff patch per file, headed by the absolute path', async () => {
    const { mock, sandbox } = await prepare();
    usePatchModel(sandbox);
    repo(sandbox.work, { 'p.txt': 'one\ntwo\nthree\n', 'del.txt': 'del\n', 'mv.txt': 'move me\n' });
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    const patchText = [
      '*** Begin Patch',
      '*** Update File: p.txt',
      '@@',
      ' one',
      '-two',
      '+TWO',
      ' three',
      '*** Add File: added.txt',
      '+added',
      '*** Delete File: del.txt',
      '*** Update File: mv.txt',
      '*** Move to: moved.txt',
      '@@',
      '-move me',
      '+moved',
      '*** End Patch',
    ].join('\n');
    toolTurn(mock, 'PATCH', [{ name: 'patch', args: { patchText } }]);
    await send(instance, stream, id, 'PATCH');
    const offered = (mock.turns()[0]?.body.tools ?? []).map((tool) => tool.function.name);
    expect(offered).toContain('patch');
    expect(offered).not.toContain('edit');
    expect(offered).not.toContain('write');

    expect(
      (await changes(instance, id)).map((entry) => [
        entry.file,
        entry.status,
        entry.additions,
        entry.deletions,
      ]),
    ).toEqual([
      ['added.txt', 'added', 1, 0],
      ['del.txt', 'deleted', 0, 1],
      ['moved.txt', 'added', 1, 0],
      ['mv.txt', 'deleted', 0, 1],
      ['p.txt', 'modified', 1, 1],
    ]);
    const [call] = await toolParts(instance, id);
    expect(call).toMatchObject({ name: 'patch', state: { status: 'completed' } });
    const header = (file: string) =>
      `Index: ${join(sandbox.work, file)}\n${'='.repeat(67)}\n--- ${join(sandbox.work, file)}\n+++ ${join(sandbox.work, file)}\n`;
    expect(call.state.metadata).toEqual({
      truncated: false,
      files: [
        {
          file: 'p.txt',
          status: 'modified',
          additions: 1,
          deletions: 1,
          patch: `${header('p.txt')}@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n`,
        },
        {
          file: 'added.txt',
          status: 'added',
          additions: 1,
          deletions: 0,
          patch: `${header('added.txt')}@@ -0,0 +1,1 @@\n+added\n`,
        },
        {
          file: 'del.txt',
          status: 'deleted',
          additions: 0,
          deletions: 1,
          patch: `${header('del.txt')}@@ -1,1 +0,0 @@\n-del\n`,
        },
        // The move: the new name, the old name's header, one entry.
        {
          file: 'moved.txt',
          status: 'modified',
          additions: 1,
          deletions: 1,
          patch: `${header('mv.txt')}@@ -1,1 +1,1 @@\n-move me\n+moved\n`,
        },
      ],
    });
  });

  // ---------------------------------------------------------------------------------------------
  // P11: the edit tools' metadata
  // ---------------------------------------------------------------------------------------------

  it("P11 (decision 8): an edit call's metadata.files has its own jsdiff patch (the path as the call gave it, 4 lines of context, one hunk per change, also for replaceAll and a 50,000-line file); write and shell calls have none", async () => {
    const { mock, sandbox } = await prepare();
    const lines = (count: number, word: string) =>
      Array.from({ length: count }, (_, i) => `${word} ${String(i + 1)}`).join('\n') + '\n';
    repo(sandbox.work, {
      'a.txt': 'alpha\n',
      'big.txt': lines(400, 'line'),
      'rep.txt': ['x', ...Array(48).fill('-'), 'x', ...Array(49).fill('-'), 'x', ''].join('\n'),
      'huge.txt': lines(50_000, 'row'),
      'old.txt': 'old\n',
    });
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    toolTurn(mock, 'EDITS', [
      { name: 'edit', args: { path: 'a.txt', oldString: 'alpha', newString: 'beta' } },
      { name: 'edit', args: { path: 'big.txt', oldString: 'line 200\n', newString: 'LINE 200\n' } },
      { name: 'edit', args: { path: 'rep.txt', oldString: 'x', newString: 'y', replaceAll: true } },
      { name: 'edit', args: { path: 'huge.txt', oldString: 'row 25000\n', newString: 'ROW\n' } },
      { name: 'write', args: { path: 'new.txt', content: 'new\n' } },
      { name: 'write', args: { path: 'old.txt', content: 'overwritten\n' } },
      { name: 'shell', args: { command: 'echo shell > shell.txt' } },
    ]);
    await send(instance, stream, id, 'EDITS');
    const calls = await toolParts(instance, id);
    expect(calls.map((call) => call.state.status)).toEqual(Array(7).fill('completed'));
    const [a, big, rep, huge, created, overwritten, shell] = calls.map(
      (call) => call.state.metadata,
    );
    const header = (file: string) =>
      `Index: ${file}\n${'='.repeat(67)}\n--- ${file}\n+++ ${file}\n`;
    expect(a).toEqual({
      truncated: false,
      files: [
        {
          file: 'a.txt',
          status: 'modified',
          additions: 1,
          deletions: 1,
          patch: `${header('a.txt')}@@ -1,1 +1,1 @@\n-alpha\n+beta\n`,
        },
      ],
    });
    expect(big.files[0].patch).toBe(
      `${header('big.txt')}@@ -196,9 +196,9 @@\n line 196\n line 197\n line 198\n line 199\n-line 200\n+LINE 200\n line 201\n line 202\n line 203\n line 204\n`,
    );
    expect(rep.files).toHaveLength(1);
    expect(rep.files[0]).toMatchObject({ file: 'rep.txt', additions: 3, deletions: 3 });
    expect(hunks(rep.files[0].patch)).toHaveLength(3);
    expect(huge.files[0]).toMatchObject({ file: 'huge.txt', additions: 1, deletions: 1 });
    expect(hunks(huge.files[0].patch)).toEqual(['@@ -24996,9 +24996,9 @@']);
    expect(huge.truncated).toBe(false);
    expect(created).toEqual({ truncated: false });
    expect(overwritten).toEqual({ truncated: false });
    expect(shell).toEqual({ status: 'completed', truncated: false, exit: 0 });
  });

  // ---------------------------------------------------------------------------------------------
  // P2: `context`
  // ---------------------------------------------------------------------------------------------

  it('P2 (SPEC-CHG-03): `context` takes a non-negative integer: 3, 1 and 0 give that many lines around each change, 100000 and no `context` the whole file, from which both sides rebuild; full, all, abc and -1 are 400', async () => {
    const { mock, sandbox } = await prepare();
    const big = Array.from({ length: 400 }, (_, i) => `line ${String(i + 1)}`).join('\n') + '\n';
    const edge = Array.from({ length: 20 }, (_, i) => `e${String(i + 1)}`).join('\n') + '\n';
    repo(sandbox.work, { 'big.txt': big, 'edge.txt': edge });
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    toolTurn(mock, 'CONTEXT', [
      { name: 'edit', args: { path: 'big.txt', oldString: 'line 200\n', newString: 'LINE 200\n' } },
      { name: 'edit', args: { path: 'edge.txt', oldString: 'e1\n', newString: 'E1\n' } },
    ]);
    await send(instance, stream, id, 'CONTEXT');
    const patches = async (query: string) =>
      Object.fromEntries(
        (await changes(instance, id, query)).map((e) => [e.file, e.patch as string]),
      );

    // AC-1 of SPEC-CHG-03: 3 lines of context, the removed and the added line, 3 lines: 8 lines.
    const three = await patches('?context=3');
    expect(hunks(three['big.txt'])).toEqual(['@@ -197,7 +197,7 @@ line 196']);
    expect(body(three['big.txt'])).toEqual([
      ' line 197',
      ' line 198',
      ' line 199',
      '-line 200',
      '+LINE 200',
      ' line 201',
      ' line 202',
      ' line 203',
    ]);
    // At the file's start fewer lines.
    expect(hunks(three['edge.txt'])).toEqual(['@@ -1,4 +1,4 @@']);
    expect(body(three['edge.txt'])).toHaveLength(5);
    const one = await patches('?context=1');
    expect(body(one['big.txt'])).toEqual([' line 199', '-line 200', '+LINE 200', ' line 201']);
    const zero = await patches('?context=0');
    expect(body(zero['big.txt'])).toEqual(['-line 200', '+LINE 200']);
    expect(hunks(zero['big.txt'])[0]).toMatch(/^@@ -200 \+200 @@/);

    // No `context`: the whole file in one hunk; 100000 is the same.
    const full = await patches('');
    expect(hunks(full['big.txt'])).toEqual(['@@ -1,400 +1,400 @@']);
    expect(body(full['big.txt'])).toHaveLength(401);
    expect(await patches('?context=100000')).toEqual(full);
    const head = git(sandbox.work, 'show', 'HEAD:big.txt');
    expect(sides(full['big.txt'])).toEqual({
      before: head,
      after: readFileSync(join(sandbox.work, 'big.txt'), 'utf8'),
    });
    expect(sides(full['edge.txt']).before).toBe(edge);

    for (const value of ['full', 'all', 'abc', '1.5']) {
      const result = await diffOf(instance, id, `?context=${value}`);
      expect(result, value).toMatchObject({
        status: 400,
        body: {
          _tag: 'InvalidRequestError',
          message: expect.stringContaining('Expected an integer'),
        },
      });
    }
    expect(await diffOf(instance, id, '?context=-1')).toMatchObject({
      status: 400,
      body: {
        _tag: 'InvalidRequestError',
        message: expect.stringContaining('greater than or equal to 0'),
      },
    });
  });

  it('P2 (SPEC-CHG-02, FR-CHG-18): file kinds: a 1-line file, no trailing newline and CRLF rebuild exactly; non-UTF-8 bytes come as U+FFFD (not rebuildable); a 2 MB PNG, a file with a NUL byte and a modified binary have an empty patch and 0/0 counts; a 50,000-line file has 50,000 lines without `context`, 8 with 3; none has `more`', async () => {
    const { mock, sandbox } = await prepare();
    const huge = Array.from({ length: 50_000 }, (_, i) => `row ${String(i + 1)}`).join('\n') + '\n';
    const binary0 = Buffer.alloc(1000, 1);
    binary0[10] = 0;
    repo(sandbox.work, {
      'one.txt': 'only\n',
      'noeol.txt': 'a\nb\nc',
      'crlf.txt': 'a\r\nb\r\nc\r\n',
      'latin1.txt': Buffer.from('caf\xe9\n', 'latin1'),
      'huge.txt': huge,
      'mod.bin': binary0,
    });
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    toolTurn(mock, 'KINDS', [
      { name: 'edit', args: { path: 'one.txt', oldString: 'only', newString: 'ONLY' } },
      { name: 'edit', args: { path: 'noeol.txt', oldString: 'c', newString: 'C' } },
      { name: 'edit', args: { path: 'crlf.txt', oldString: 'b', newString: 'B' } },
      {
        name: 'shell',
        args: {
          command: [
            "sed -i 's/^row 25000$/ROW 25000/' huge.txt",
            "printf 'caf\\350\\n' > latin1.txt",
            "printf '\\211PNG\\r\\n\\032\\n' > img.png && head -c 1999992 /dev/urandom >> img.png",
            "printf 'x\\0y' > nul.bin",
            "printf 'zz' >> mod.bin",
          ].join(' && '),
        },
      },
    ]);
    await send(instance, stream, id, 'KINDS');
    expect(readFileSync(join(sandbox.work, 'img.png')).length).toBe(2_000_000);

    for (const query of ['', '?context=3']) {
      const diff = await changes(instance, id, query);
      const of = (file: string) => diff.find((entry) => entry.file === file);
      expect(names(diff)).toEqual([
        'crlf.txt',
        'huge.txt',
        'img.png',
        'latin1.txt',
        'mod.bin',
        'noeol.txt',
        'nul.bin',
        'one.txt',
      ]);
      for (const entry of diff) expect(entry, entry.file).not.toHaveProperty('more');
      expect(of('one.txt')?.patch).toMatch(/\n@@ -1 \+1 @@\n-only\n\+ONLY\n$/);
      expect(of('noeol.txt')?.patch).toMatch(
        /\n@@ -1,3 \+1,3 @@\n a\n b\n-c\n\\ No newline at end of file\n\+C\n\\ No newline at end of file\n$/,
      );
      expect(sides(of('noeol.txt')!.patch)).toEqual({ before: 'a\nb\nc', after: 'a\nb\nC' });
      expect(of('crlf.txt')?.patch).toMatch(/\n@@ -1,3 \+1,3 @@\n a\r\n-b\r\n\+B\r\n c\r\n$/);
      expect(sides(of('crlf.txt')!.patch)).toEqual({
        before: 'a\r\nb\r\nc\r\n',
        after: 'a\r\nB\r\nc\r\n',
      });
      // Both bytes (0xE9 before, 0xE8 after) are lost.
      expect(of('latin1.txt')).toMatchObject({ additions: 1, deletions: 1 });
      expect(of('latin1.txt')?.patch).toMatch(/\n@@ -1 \+1 @@\n-caf�\n\+caf�\n$/);
      for (const [file, status] of [
        ['img.png', 'added'],
        ['nul.bin', 'added'],
        ['mod.bin', 'modified'],
      ]) {
        expect(of(file!)).toEqual({ file, status, patch: '', additions: 0, deletions: 0 });
      }
      expect(of('huge.txt')).toMatchObject({ status: 'modified', additions: 1, deletions: 1 });
      expect(body(of('huge.txt')!.patch)).toHaveLength(query === '' ? 50_001 : 8);
    }
    const full = await changes(instance, id);
    expect(sides(full.find((entry) => entry.file === 'huge.txt').patch).before).toBe(huge);
  }, 90_000);

  it('P2 (SPEC-CHG-01): the patches of one diff share a 10 MB cap: without `context`, a 10 MB change and every file after it in path order get a header-only placeholder (counts kept, no `more`); with context=3 all are complete; a revert restores the 10 MB file', async () => {
    const { mock, sandbox } = await prepare();
    // 110,000 lines of 100 bytes: the whole-file patch is over 10 MB.
    const big =
      Array.from(
        { length: 110_000 },
        (_, i) => `${String(i).padStart(8, '0')} ${'x'.repeat(90)}`,
      ).join('\n') + '\n';
    repo(sandbox.work, { 'a.txt': 'a\n', 'm.txt': big, 'z.txt': 'z\n' });
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    toolTurn(mock, 'TENMB', [
      {
        name: 'shell',
        args: {
          command: "sed -i 's/^00050000 /CHANGED! /' m.txt && echo A >> a.txt && echo Z >> z.txt",
        },
      },
    ]);
    const user = await send(instance, stream, id, 'TENMB');

    const full = await changes(instance, id);
    expect(full.map((entry) => [entry.file, entry.additions, entry.deletions])).toEqual([
      ['a.txt', 1, 0],
      ['m.txt', 1, 1],
      ['z.txt', 1, 0],
    ]);
    expect(full[0].patch).toMatch(/\n@@ -1 \+1,2 @@\n a\n\+A\n$/);
    expect(full[1]).toEqual({
      file: 'm.txt',
      status: 'modified',
      additions: 1,
      deletions: 1,
      patch: placeholder('m.txt'),
    });
    expect(full[2]).toEqual({
      file: 'z.txt',
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch: placeholder('z.txt'),
    });

    const compact = await changes(instance, id, '?context=3');
    expect(body(compact[1].patch)).toHaveLength(8);
    expect(compact[1].patch).toContain('\n+CHANGED! ');
    expect(compact[2].patch).toMatch(/\n@@ -1 \+1,2 @@\n z\n\+Z\n$/);

    const staged = await instance.api('POST', `/api/session/${id}/revert/stage`, {
      messageID: user,
      files: true,
    });
    expect(staged.status).toBe(200);
    expect(names(staged.body.data.files)).toEqual(['a.txt', 'm.txt', 'z.txt']);
    expect(readFileSync(join(sandbox.work, 'm.txt'), 'utf8')).toBe(big);
  }, 120_000);

  // ---------------------------------------------------------------------------------------------
  // P3: `from` and `to`
  // ---------------------------------------------------------------------------------------------

  it("P3 (SPEC-CHG-01): `from` takes the user message that started a turn; without it the newest user message's turn; `to` extends the range through a later turn; an assistant ID or `to` before `from` is 400, an unknown ID 404", async () => {
    const { mock, sandbox } = await prepare();
    repo(sandbox.work, { 'keep.txt': 'keep\n' });
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    toolTurn(mock, 'T1', [{ name: 'write', args: { path: 'one.txt', content: '1\n' } }]);
    const u1 = await send(instance, stream, id, 'T1');
    toolTurn(mock, 'T2', [{ name: 'write', args: { path: 'two.txt', content: '2\n' } }]);
    const u2 = await send(instance, stream, id, 'T2');
    const u3 = await send(instance, stream, id, 'T3');

    expect(await changes(instance, id)).toEqual([]);
    expect(await changes(instance, id, `?from=${u3}`)).toEqual([]);
    expect(names(await changes(instance, id, `?from=${u1}`))).toEqual(['one.txt']);
    expect(names(await changes(instance, id, `?from=${u2}`))).toEqual(['two.txt']);
    expect(names(await changes(instance, id, `?from=${u1}&to=${u2}`))).toEqual([
      'one.txt',
      'two.txt',
    ]);
    expect(names(await changes(instance, id, `?from=${u1}&to=${u3}`))).toEqual([
      'one.txt',
      'two.txt',
    ]);

    // `to` alone: `from` is the newest user message, so `to` lies before it.
    expect(await diffOf(instance, id, `?to=${u2}`)).toEqual({
      status: 400,
      body: { _tag: 'InvalidRequestError', message: `Message ${u2} precedes ${u3}`, field: 'to' },
    });
    expect(await diffOf(instance, id, `?from=${u2}&to=${u1}`)).toMatchObject({
      status: 400,
      body: { field: 'to', message: `Message ${u1} precedes ${u2}` },
    });
    const [answer] = await ids(instance, id, 'assistant');
    expect(await diffOf(instance, id, `?from=${answer!}`)).toEqual({
      status: 400,
      body: {
        _tag: 'InvalidRequestError',
        message: `Message ${answer!} is not a user message`,
        field: 'from',
      },
    });
    expect(await diffOf(instance, id, '?from=msg_unknown')).toEqual({
      status: 404,
      body: {
        _tag: 'MessageNotFoundError',
        sessionID: id,
        messageID: 'msg_unknown',
        message: 'Message not found: msg_unknown',
      },
    });
  });

  it("P3, P6 (SPEC-CHG-01, FR-CHG-20): a prompt steered into a running turn is part of it; while a tool call runs, the diff compares with the working copy, the user's edits included; afterwards both prompts give the whole turn; stage, clear and commit are 409 while the session works", async () => {
    const { mock, sandbox } = await prepare();
    repo(sandbox.work, { 'a.txt': 'a\n' });
    const flag = join(sandbox.root, 'go.flag');
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    // A first turn, so the session has an idle marker (see the next test for a session without).
    const first = await send(instance, stream, id, 'FIRST');
    let releaseStep = () => {};
    const stepMayEnd = new Promise<void>((resolve) => {
      releaseStep = resolve;
    });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('RUN'), notAfterTool),
        calls: [{ name: 'write', args: { path: 'run.txt', content: 'run\n' } }],
        after: stepMayEnd,
      },
      {
        kind: 'tools',
        when: both(fromUser('STEERED'), notAfterTool),
        calls: [
          {
            name: 'shell',
            args: {
              command: `echo partial > partial.txt && while [ ! -f ${flag} ]; do sleep 0.1; done`,
            },
          },
        ],
      },
      { kind: 'text', when: afterTool, text: 'Done.' },
    );
    const from = stream.mark();
    const run = (await prompt(instance, id, { text: 'RUN' })).id as string;
    await eventually('the model got RUN', () =>
      mock.turns().some(fromUser('RUN')) ? true : undefined,
    );
    const steered = (await prompt(instance, id, { text: 'STEERED', delivery: 'steer' }))
      .id as string;
    releaseStep();
    await eventually('the shell call runs', () =>
      existsSync(join(sandbox.work, 'partial.txt')) ? true : undefined,
    );
    writeFileSync(join(sandbox.work, 'user.txt'), 'by the user\n');
    writeFileSync(join(sandbox.work, 'a.txt'), 'a by the user\n');

    const running = ['a.txt', 'partial.txt', 'run.txt', 'user.txt'];
    expect(names(await changes(instance, id))).toEqual(running);
    expect(names(await changes(instance, id, `?from=${run}`))).toEqual(running);
    expect(await changes(instance, id, `?from=${first}`)).toEqual([]);

    const busy = { status: 409, body: { _tag: 'SessionBusyError', sessionID: id } };
    expect(
      await instance.api('POST', `/api/session/${id}/revert/stage`, {
        messageID: run,
        files: true,
      }),
    ).toMatchObject(busy);
    expect(await instance.api('DELETE', `/api/session/${id}/revert`)).toMatchObject(busy);
    expect(await instance.api('POST', `/api/session/${id}/revert/commit`)).toMatchObject(busy);

    writeFileSync(flag, '');
    expect((await executionEnd(stream, id, { from })).type).toBe('session.execution.succeeded');
    await waitIdle(instance, id);
    // One execution, one turn.
    expect(
      typesOf(stream, id, from).filter((type) => type === 'session.execution.started'),
    ).toHaveLength(1);
    expect(names(await changes(instance, id, `?from=${run}`))).toEqual(running);
    expect(await changes(instance, id, `?from=${steered}`)).toEqual(
      await changes(instance, id, `?from=${run}`),
    );
    expect(await changes(instance, id)).toEqual(await changes(instance, id, `?from=${run}`));
  });

  it("P3 (SPEC-CHG-01): in a session without idle markers (OpenCode killed during its first turn) a prompt's turn runs to the next user message; once a later turn has ended, the killed turn and that turn form one range", async () => {
    const { mock, sandbox } = await prepare();
    repo(sandbox.work, { 'a.txt': 'a\n' });
    const first = await startOpencode({ binary, sandbox });
    const stream = await first.events();
    const id = (await createSession(first, sandbox.work)).id as string;
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('KILLED'), notAfterTool),
        calls: [{ name: 'write', args: { path: 'killed.txt', content: 'k\n' } }],
      },
      { kind: 'hang', when: both(fromUser('KILLED'), afterTool) },
    );
    const killed = (await prompt(first, id, { text: 'KILLED' })).id as string;
    await stream.waitFor(
      'the write step ended',
      (event) => event.type === 'session.step.ended' && event.data.sessionID === id,
    );
    await eventually('the next step asks the model', () =>
      mock.turns().filter(fromUser('KILLED')).length === 2 ? true : undefined,
    );
    first.child.kill('SIGKILL');
    await first.exited;
    mock.release();

    const second = await startOpencode({ binary, sandbox });
    const stream2 = await second.events();
    expect((await messages(second, id)).map((m) => m.type)).not.toContain('idle');
    expect(names(await changes(second, id))).toEqual(['killed.txt']);
    toolTurn(mock, 'NEXT', [{ name: 'write', args: { path: 'next.txt', content: 'n\n' } }]);
    const next = await send(second, stream2, id, 'NEXT');
    expect(names(await changes(second, id, `?from=${killed}`))).toEqual(['killed.txt', 'next.txt']);
    expect(names(await changes(second, id, `?from=${next}`))).toEqual(['killed.txt', 'next.txt']);
  });

  it("P3 (SPEC-CHG-01): a fork has new message IDs and its own diff (the source's IDs are 404 there); after a move, a range across it is 400 and a turn in the new folder without Git has no changes", async () => {
    const { mock, sandbox } = await prepare();
    repo(sandbox.work, { 'a.txt': 'a\n' });
    const other = join(sandbox.root, 'other');
    mkdirSync(other);
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    toolTurn(mock, 'T1', [{ name: 'write', args: { path: 'one.txt', content: '1\n' } }]);
    const u1 = await send(instance, stream, id, 'T1');

    const forked = await instance.api('POST', `/api/session/${id}/fork`, {});
    expect(forked.status).toBe(200);
    const fork = forked.body.data.id as string;
    const forkUsers = await ids(instance, fork, 'user');
    expect(forkUsers).toHaveLength(1);
    expect(forkUsers[0]).not.toBe(u1);
    expect(names(await changes(instance, fork))).toEqual(['one.txt']);
    expect(names(await changes(instance, fork, `?from=${forkUsers[0]!}`))).toEqual(['one.txt']);
    expect((await diffOf(instance, fork, `?from=${u1}`)).status).toBe(404);

    expect(
      (await instance.api('POST', `/api/session/${id}/move`, { directory: other })).status,
    ).toBe(204);
    toolTurn(mock, 'T2', [{ name: 'write', args: { path: 'two.txt', content: '2\n' } }]);
    const u2 = await send(instance, stream, id, 'T2');
    expect((await messages(instance, id)).map((m) => m.type)).toContain('location-switched');
    expect(existsSync(join(other, 'two.txt'))).toBe(true);
    expect(await changes(instance, id, `?from=${u2}`)).toEqual([]);
    expect(names(await changes(instance, id, `?from=${u1}`))).toEqual(['one.txt']);
    expect(await diffOf(instance, id, `?from=${u1}&to=${u2}`)).toEqual({
      status: 400,
      body: {
        _tag: 'InvalidRequestError',
        message: 'Turn range spans a location change',
        field: 'to',
      },
    });
  });

  // ---------------------------------------------------------------------------------------------
  // P4 and P8: subagents
  // ---------------------------------------------------------------------------------------------

  it("P4, P8 (decision 2): the parent writes a.ts, then its child writes a.ts and b.ts while the parent's next step runs: the parent's turn diff, that step's step.ended.files and the child's diff all have both files; a revert of the parent's turn restores both (the child's files of that step too) and keeps the child session", async () => {
    const { mock, sandbox } = await prepare();
    repo(sandbox.work, { 'a.ts': 'base\n' });
    const started = join(sandbox.root, 'started.flag');
    const go = join(sandbox.root, 'go.flag');
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const parent = (await createSession(instance, sandbox.work)).id as string;
    let releaseChild = () => {};
    const childMay = new Promise<void>((resolve) => {
      releaseChild = resolve;
    });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [
          { name: 'write', args: { path: 'a.ts', content: 'parent\n' } },
          subagentCall('CHILD'),
        ],
      },
      {
        kind: 'tools',
        when: both(fromUser('CHILD'), notAfterTool),
        calls: [
          { name: 'write', args: { path: 'a.ts', content: 'child\n' } },
          { name: 'write', args: { path: 'b.ts', content: 'child b\n' } },
        ],
        after: childMay,
      },
      { kind: 'text', when: both(fromUser('CHILD'), afterTool), text: 'Child result.' },
      // The parent's second step runs a shell call that waits until the child is done.
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), afterTool),
        calls: [
          {
            name: 'shell',
            args: { command: `touch ${started} && while [ ! -f ${go} ]; do sleep 0.1; done` },
          },
        ],
      },
      { kind: 'text', when: both(fromUser('PARENT'), afterTool), text: 'Parent done.' },
    );
    const from = stream.mark();
    const user = (await prompt(instance, parent, { text: 'PARENT' })).id as string;
    const created = await stream.waitFor(
      'the child was created',
      (event) => event.type === 'session.created' && event.data.parentID === parent,
    );
    const child = created.data.sessionID as string;
    await eventually('the parent runs its second step', () =>
      existsSync(started) ? true : undefined,
    );
    releaseChild();
    await executionEnd(stream, child);
    writeFileSync(go, '');
    expect((await executionEnd(stream, parent, { from })).type).toBe('session.execution.succeeded');
    await waitIdle(instance, parent);

    const parentDiff = await changes(instance, parent, `?from=${user}`);
    expect(parentDiff.map((entry) => [entry.file, entry.status])).toEqual([
      ['a.ts', 'modified'],
      ['b.ts', 'added'],
    ]);
    expect(parentDiff[0].patch).toMatch(/\n-base\n\+child\n$/);
    const steps = eventsOf(stream, parent, from)
      .filter((event) => event.type === 'session.step.ended')
      .map((event) => event.data.files);
    expect(steps).toEqual([['a.ts'], ['a.ts', 'b.ts'], []]);
    const childDiff = await changes(instance, child);
    expect(childDiff.map((entry) => [entry.file, entry.status])).toEqual([
      ['a.ts', 'modified'],
      ['b.ts', 'added'],
    ]);
    expect(childDiff[0].patch).toMatch(/\n-parent\n\+child\n$/);

    // P8: the revert takes the files of the parent's steps, which name the child's files too.
    const staged = await instance.api('POST', `/api/session/${parent}/revert/stage`, {
      messageID: user,
      files: true,
    });
    expect(staged.status).toBe(200);
    expect(names(staged.body.data.files)).toEqual(['a.ts', 'b.ts']);
    expect(read(join(sandbox.work, 'a.ts'))).toBe('base\n');
    expect(read(join(sandbox.work, 'b.ts'))).toBeNull();
    expect((await instance.api('GET', `/api/session/${child}`)).status).toBe(200);
    expect((await instance.api('POST', `/api/session/${parent}/revert/commit`)).status).toBe(204);
    expect((await instance.api('GET', `/api/session/${child}`)).status).toBe(200);
    expect(names(await changes(instance, child))).toEqual(['a.ts', 'b.ts']);
  });

  it("P4, P6 (decision 2): a child that finishes after the parent's turn: its edits are in no diff of the parent (the result turn starts with a synthetic message, which `from` does not take), only in the child's; while only the child works the parent can be reverted, the child cannot (409)", async () => {
    const { mock, sandbox } = await prepare();
    repo(sandbox.work, { 'a.ts': 'base\n' });
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const parent = (await createSession(instance, sandbox.work)).id as string;
    let releaseChild = () => {};
    const childMay = new Promise<void>((resolve) => {
      releaseChild = resolve;
    });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [
          { name: 'write', args: { path: 'a.ts', content: 'parent\n' } },
          subagentCall('CHILD'),
        ],
      },
      {
        kind: 'tools',
        when: both(fromUser('CHILD'), notAfterTool),
        calls: [
          { name: 'write', args: { path: 'a.ts', content: 'child\n' } },
          { name: 'write', args: { path: 'b.ts', content: 'child b\n' } },
        ],
        after: childMay,
      },
      { kind: 'text', when: both(fromUser('CHILD'), afterTool), text: 'Child result.' },
      { kind: 'text', when: both(fromUser('PARENT'), afterTool), text: 'Parent done.' },
    );
    const from = stream.mark();
    const user = (await prompt(instance, parent, { text: 'PARENT' })).id as string;
    const created = await stream.waitFor(
      'the child was created',
      (event) => event.type === 'session.created' && event.data.parentID === parent,
    );
    const child = created.data.sessionID as string;
    expect((await executionEnd(stream, parent, { from })).type).toBe('session.execution.succeeded');
    await eventually('the child asks the model', () =>
      mock.turns().some(fromUser('CHILD')) ? true : undefined,
    );

    // P6: only the child works.
    expect(
      await instance.api('POST', `/api/session/${child}/revert/stage`, {
        messageID: user,
        files: true,
      }),
    ).toMatchObject({ status: 409, body: { _tag: 'SessionBusyError', sessionID: child } });
    const staged = await instance.api('POST', `/api/session/${parent}/revert/stage`, {
      messageID: user,
      files: true,
    });
    expect(staged.status).toBe(200);
    expect(names(staged.body.data.files)).toEqual(['a.ts']);
    expect(read(join(sandbox.work, 'a.ts'))).toBe('base\n');
    expect((await instance.api('DELETE', `/api/session/${parent}/revert`)).status).toBe(204);
    expect(read(join(sandbox.work, 'a.ts'))).toBe('parent\n');

    const answered = stream.mark();
    releaseChild();
    await executionEnd(stream, child, { from: answered });
    expect((await executionEnd(stream, parent, { from: answered })).type).toBe(
      'session.execution.succeeded',
    );
    await waitIdle(instance, parent);
    const types = (await messages(instance, parent)).map((m) => m.type);
    expect(types).toContain('synthetic');
    expect(types.filter((type) => type === 'user')).toHaveLength(1);
    for (const query of ['', `?from=${user}`]) {
      const diff = await changes(instance, parent, query);
      expect(names(diff)).toEqual(['a.ts']);
      expect(diff[0].patch).toMatch(/\n-base\n\+parent\n$/);
    }
    expect(names(await changes(instance, child))).toEqual(['a.ts', 'b.ts']);
  });

  it("P13 (#286): a task's range cannot end at a subagent's result turn: `to` naming its synthetic message or an answer of its turn is 400 (not a user message), `from` alone leaves the result turn's writes out, and only a range to a later user turn has them, with that turn's own", async () => {
    const { mock, sandbox } = await prepare();
    repo(sandbox.work, { 'a.ts': 'base\n' });
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const parent = (await createSession(instance, sandbox.work)).id as string;
    let releaseChild = () => {};
    const childMay = new Promise<void>((resolve) => {
      releaseChild = resolve;
    });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [
          { name: 'write', args: { path: 'a.ts', content: 'parent\n' } },
          subagentCall('CHILD'),
        ],
      },
      { kind: 'text', when: both(fromUser('PARENT'), afterTool), text: 'Parent done.' },
      { kind: 'text', when: fromUser('CHILD'), text: 'Child result.', after: childMay },
      // The result turn changes the user turn's path again, and one of its own.
      {
        kind: 'tools',
        when: both(fromUser('background-result'), notAfterTool),
        calls: [
          { name: 'write', args: { path: 'a.ts', content: 'later\n' } },
          { name: 'write', args: { path: 'later.ts', content: 'later\n' } },
        ],
      },
      { kind: 'text', when: both(fromUser('background-result'), afterTool), text: 'Noted.' },
    );
    const user = await send(instance, stream, parent, 'PARENT');
    releaseChild();
    await eventually('the result turn wrote', () =>
      read(join(sandbox.work, 'later.ts')) !== null &&
      mock.turns().some(both(fromUser('background-result'), afterTool))
        ? true
        : undefined,
    );
    await eventually('the result turn ended', async () =>
      (await messages(instance, parent)).filter((m) => m.type === 'idle').length === 2
        ? true
        : undefined,
    );
    await waitIdle(instance, parent);
    const all = await messages(instance, parent);
    const synthetic = all.find((m) => m.type === 'synthetic')?.id as string;
    expect(synthetic).toEqual(expect.any(String));
    const answer = all
      .slice(all.findIndex((m) => m.id === synthetic) + 1)
      .find((m) => m.type === 'assistant')?.id as string;
    expect(answer).toEqual(expect.any(String));
    const notUser = (message: string) => ({
      status: 400,
      body: {
        _tag: 'InvalidRequestError',
        message: `Message ${message} is not a user message`,
        field: 'to',
      },
    });
    const userTurnOnly = async (query: string) => {
      const diff = await changes(instance, parent, query);
      expect(names(diff)).toEqual(['a.ts']);
      expect(diff[0].patch).toMatch(/\n-base\n\+parent\n$/);
    };

    // At the task's end: no range reaches the result turn.
    await userTurnOnly('');
    await userTurnOnly(`?from=${user}`);
    expect(await diffOf(instance, parent, `?from=${user}&to=${synthetic}`)).toEqual(
      notUser(synthetic),
    );
    expect(await diffOf(instance, parent, `?from=${user}&to=${answer}`)).toEqual(notUser(answer));
    expect(await diffOf(instance, parent, `?to=${synthetic}`)).toEqual(notUser(synthetic));

    // A later user turn: the range to it has the result turn's writes, and its own (b.ts).
    toolTurn(mock, 'SECOND', [{ name: 'write', args: { path: 'b.ts', content: 'b\n' } }]);
    const second = await send(instance, stream, parent, 'SECOND');
    await userTurnOnly(`?from=${user}`);
    expect(await diffOf(instance, parent, `?from=${user}&to=${synthetic}`)).toEqual(
      notUser(synthetic),
    );
    const range = await changes(instance, parent, `?from=${user}&to=${second}`);
    expect(names(range)).toEqual(['a.ts', 'b.ts', 'later.ts']);
    expect(range[0].patch).toMatch(/\n-base\n\+later\n$/);
    expect(names(await changes(instance, parent))).toEqual(['b.ts']);
  });

  it("P8 (SPEC-CHG-07): a child result that arrives while the parent has a staged revert waits in the parent's inbox and starts no turn; DELETE of the revert lets it run", async () => {
    const { mock, sandbox } = await prepare();
    repo(sandbox.work, { 'a.ts': 'base\n' });
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const parent = (await createSession(instance, sandbox.work)).id as string;
    let releaseChild = () => {};
    const childMay = new Promise<void>((resolve) => {
      releaseChild = resolve;
    });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [
          { name: 'write', args: { path: 'a.ts', content: 'parent\n' } },
          subagentCall('CHILD'),
        ],
      },
      {
        kind: 'tools',
        when: both(fromUser('CHILD'), notAfterTool),
        calls: [{ name: 'write', args: { path: 'b.ts', content: 'child b\n' } }],
        after: childMay,
      },
      { kind: 'text', when: both(fromUser('CHILD'), afterTool), text: 'Child result.' },
      { kind: 'text', when: both(fromUser('PARENT'), afterTool), text: 'Parent done.' },
    );
    const from = stream.mark();
    const user = (await prompt(instance, parent, { text: 'PARENT' })).id as string;
    const created = await stream.waitFor(
      'the child was created',
      (event) => event.type === 'session.created' && event.data.parentID === parent,
    );
    const child = created.data.sessionID as string;
    await executionEnd(stream, parent, { from });
    await waitIdle(instance, parent);
    expect(
      (
        await instance.api('POST', `/api/session/${parent}/revert/stage`, {
          messageID: user,
          files: true,
        })
      ).status,
    ).toBe(200);

    const answered = stream.mark();
    releaseChild();
    await executionEnd(stream, child, { from: answered });
    const result = await stream.waitFor(
      'the result is in the parent inbox',
      (event) =>
        event.type === 'session.inbox.enqueued' &&
        event.data.sessionID === parent &&
        event.data.item.type === 'synthetic',
      { from: answered },
    );
    await sleep(1500);
    expect(typesOf(stream, parent, answered)).not.toContain('session.execution.started');
    const inbox = (await instance.api('GET', `/api/session/${parent}/inbox`)).body.data as any[];
    expect(inbox.map((item) => [item.type, item.delivery])).toEqual([['synthetic', 'steer']]);
    expect(inbox[0].payload).toEqual(result.data.item.payload);
    expect(inbox[0].payload.metadata).toMatchObject({ source: 'subagent', childID: child });
    expect((await instance.api('GET', `/api/session/${parent}`)).body.data.revert.messageID).toBe(
      user,
    );
    // The child's write happened under the staged revert.
    expect(read(join(sandbox.work, 'b.ts'))).toBe('child b\n');

    const cleared = stream.mark();
    expect((await instance.api('DELETE', `/api/session/${parent}/revert`)).status).toBe(204);
    expect((await executionEnd(stream, parent, { from: cleared })).type).toBe(
      'session.execution.succeeded',
    );
    expect(lastUserText(mock.turns().at(-1))).toContain('<background-result kind="subagent"');
  });

  // ---------------------------------------------------------------------------------------------
  // P5: snapshot limits
  // ---------------------------------------------------------------------------------------------

  it.each([
    { name: 'snapshots: false', config: { snapshots: false }, git: true },
    { name: 'a folder without Git', config: {}, git: false },
  ])(
    'P5 (F4): with $name a step has no snapshot and no files, the diff is [], and stage {files: true} answers 200 with no snapshot and files [] and restores nothing; commit drops the messages',
    async ({ config, git: withGit }) => {
      const { mock, sandbox } = await prepare({ config });
      if (withGit) repo(sandbox.work, { 'a.txt': 'a\n' });
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      const id = (await createSession(instance, sandbox.work)).id as string;
      toolTurn(mock, 'NOSNAP', [{ name: 'write', args: { path: 'new.txt', content: 'n\n' } }]);
      const from = stream.mark();
      const user = await send(instance, stream, id, 'NOSNAP');
      const steps = eventsOf(stream, id, from).filter(
        (event) => event.type === 'session.step.ended',
      );
      expect(steps).toHaveLength(2);
      for (const step of steps) {
        expect(step.data).not.toHaveProperty('snapshot');
        expect(step.data).not.toHaveProperty('files');
      }
      for (const answer of (await messages(instance, id)).filter((m) => m.type === 'assistant')) {
        expect(answer).not.toHaveProperty('snapshot');
      }
      expect(await changes(instance, id)).toEqual([]);
      expect(
        await instance.api('POST', `/api/session/${id}/revert/stage`, {
          messageID: user,
          files: true,
        }),
      ).toEqual({ status: 200, body: { data: { messageID: user, files: [] } } });
      expect(read(join(sandbox.work, 'new.txt'))).toBe('n\n');
      expect((await instance.api('POST', `/api/session/${id}/revert/commit`)).status).toBe(204);
      expect(await messages(instance, id)).toEqual([]);
      expect(read(join(sandbox.work, 'new.txt'))).toBe('n\n');
    },
  );

  it('P5 (SPEC-CHG-07, F4): paths are relative to the Git root, not the session folder; ignored files, untracked files over 2 MiB, files outside the session folder or the repository are neither listed nor restored; a symlink is listed and removed by a revert', async () => {
    const { mock, sandbox } = await prepare();
    repo(sandbox.work, { '.gitignore': '*.log\n', 'pkg/p.txt': 'p\n' });
    const pkg = join(sandbox.work, 'pkg');
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, pkg)).id as string;
    const outside = join(sandbox.root, 'outside-repo.txt');
    toolTurn(mock, 'LIMITS', [
      { name: 'write', args: { path: 'ignored.log', content: 'log\n' } },
      {
        name: 'shell',
        args: {
          command: [
            "head -c 2097152 /dev/zero | tr '\\0' 'a' > exact.txt",
            "head -c 2097153 /dev/zero | tr '\\0' 'a' > over.txt",
            'echo out > ../outside-session.txt',
            `echo root > ${outside}`,
            'ln -s p.txt link.txt',
            'echo p2 >> p.txt',
          ].join(' && '),
        },
      },
    ]);
    const from = stream.mark();
    const user = await send(instance, stream, id, 'LIMITS');
    const listed = ['pkg/exact.txt', 'pkg/link.txt', 'pkg/p.txt'];
    expect(stepFiles(stream, id, from)).toEqual(listed);
    const diff = await changes(instance, id);
    expect(names(diff)).toEqual(listed);
    expect(diff[1].patch).toContain('\nnew file mode 120000\n');
    expect(diff[1].patch).toContain('\n+p.txt\n\\ No newline at end of file\n');

    const staged = await instance.api('POST', `/api/session/${id}/revert/stage`, {
      messageID: user,
      files: true,
    });
    expect(
      (staged.body.data.files as { file: string; status: string }[]).map((entry) => [
        entry.file,
        entry.status,
      ]),
    ).toEqual([
      ['pkg/exact.txt', 'deleted'],
      ['pkg/link.txt', 'deleted'],
      ['pkg/p.txt', 'modified'],
    ]);
    expect(existsSync(join(pkg, 'exact.txt'))).toBe(false);
    expect(() => lstatSync(join(pkg, 'link.txt'))).toThrow();
    expect(read(join(pkg, 'p.txt'))).toBe('p\n');
    for (const kept of [
      join(pkg, 'ignored.log'),
      join(pkg, 'over.txt'),
      join(sandbox.work, 'outside-session.txt'),
      outside,
    ]) {
      expect(existsSync(kept), kept).toBe(true);
    }
  });

  // ---------------------------------------------------------------------------------------------
  // P6 and P7: stage, clear, commit
  // ---------------------------------------------------------------------------------------------

  it('P6 (SPEC-CHG-07): stage {messageID, files: true} restores the files at once; response, event and Session.Info.revert carry {messageID, snapshot, files} with the patches of the revert itself; the messages stay; staging earlier, later, without `files` and with `files: false` moves the boundary; an assistant ID is a boundary too; an unknown ID is 404; DELETE restores everything', async () => {
    const { mock, sandbox } = await prepare();
    repo(sandbox.work, { 's.txt': 's0\n' });
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    const users: string[] = [];
    for (const n of ['1', '2', '3']) {
      toolTurn(mock, `T${n}`, [
        { name: 'write', args: { path: `f${n}.txt`, content: `f${n}\n` } },
        { name: 'write', args: { path: 's.txt', content: `s${n}\n` } },
      ]);
      users.push(await send(instance, stream, id, `T${n}`));
    }
    const [u1, u2, u3] = users as [string, string, string];
    const disk = () =>
      ['s.txt', 'f1.txt', 'f2.txt', 'f3.txt'].map(
        (f) => read(join(sandbox.work, f))?.trim() ?? null,
      );
    const before = await messages(instance, id);
    expect(before).toHaveLength(12);
    const stage = async (body: Record<string, unknown>) => {
      const from = stream.mark();
      const result = await instance.api('POST', `/api/session/${id}/revert/stage`, body);
      if (result.status === 200) {
        const event = await stream.waitFor(
          'session.revert.staged',
          (e) => e.type === 'session.revert.staged' && e.data.sessionID === id,
          { from },
        );
        expect(event.data.revert).toEqual(result.body.data);
        expect((await instance.api('GET', `/api/session/${id}`)).body.data.revert).toEqual(
          result.body.data,
        );
      }
      return result;
    };
    const summary = (files: any[]) => files.map((f) => [f.file, f.status, body(f.patch).join('|')]);

    // The last of 3 turns.
    const last = await stage({ messageID: u3, files: true });
    expect(last.status).toBe(200);
    expect(last.body.data).toEqual({
      messageID: u3,
      snapshot: expect.stringMatching(/^[0-9a-f]{40}$/),
      files: expect.any(Array),
    });
    expect(summary(last.body.data.files)).toEqual([
      ['f3.txt', 'deleted', '-f3'],
      ['s.txt', 'modified', '-s3|+s2'],
    ]);
    expect(disk()).toEqual(['s2', 'f1', 'f2', null]);
    expect((await messages(instance, id)).map((m) => m.id)).toEqual(before.map((m) => m.id));
    const snapshot = last.body.data.snapshot as string;

    // Earlier: the first turn. The snapshot stays the one before the first stage.
    const earliest = await stage({ messageID: u1, files: true });
    expect(earliest.body.data.snapshot).toBe(snapshot);
    expect(summary(earliest.body.data.files)).toEqual([
      ['f1.txt', 'deleted', '-f1'],
      ['f2.txt', 'deleted', '-f2'],
      ['f3.txt', 'deleted', '-f3'],
      ['s.txt', 'modified', '-s3|+s0'],
    ]);
    expect(disk()).toEqual(['s0', null, null, null]);

    // Later again, then without `files`: the same.
    for (const body of [{ messageID: u2, files: true }, { messageID: u2 }]) {
      const later = await stage(body);
      expect(summary(later.body.data.files)).toEqual([
        ['f2.txt', 'deleted', '-f2'],
        ['f3.txt', 'deleted', '-f3'],
        ['s.txt', 'modified', '-s3|+s1'],
      ]);
      expect(disk()).toEqual(['s1', 'f1', null, null]);
    }

    // `files: false` puts back what the earlier stage changed and stages without files.
    const noFiles = await stage({ messageID: u1, files: false });
    expect(noFiles.body.data).toEqual({ messageID: u1, snapshot, files: [] });
    expect(disk()).toEqual(['s3', 'f1', 'f2', 'f3']);

    // The text answer of turn 1 (after its write step) as the boundary: turns 2 and 3.
    const answers = before.filter((m) => m.type === 'assistant').map((m) => m.id as string);
    const atAnswer = await stage({ messageID: answers[1], files: true });
    expect(atAnswer.body.data.messageID).toBe(answers[1]);
    expect(summary(atAnswer.body.data.files)).toEqual([
      ['f2.txt', 'deleted', '-f2'],
      ['f3.txt', 'deleted', '-f3'],
      ['s.txt', 'modified', '-s3|+s1'],
    ]);

    expect(await stage({ messageID: 'msg_unknown', files: true })).toEqual({
      status: 404,
      body: {
        _tag: 'MessageNotFoundError',
        sessionID: id,
        messageID: 'msg_unknown',
        message: 'Message not found: msg_unknown',
      },
    });
    expect(disk()).toEqual(['s1', 'f1', null, null]);
    const kept = (await messages(instance, id)).map((m) => m.id);
    expect(kept).toEqual(before.map((m) => m.id));

    const from = stream.mark();
    expect((await instance.api('DELETE', `/api/session/${id}/revert`)).status).toBe(204);
    expect(disk()).toEqual(['s3', 'f1', 'f2', 'f3']);
    expect(
      (await stream.waitFor('cleared', (e) => e.type === 'session.revert.cleared', { from })).data,
    ).toEqual({ sessionID: id });
    expect((await instance.api('GET', `/api/session/${id}`)).body.data).not.toHaveProperty(
      'revert',
    );
    // The clear adds an idle marker after the kept messages.
    const after = await messages(instance, id);
    expect(after.slice(0, 12).map((m) => m.id)).toEqual(kept);
    expect(after.slice(12).map((m) => [m.type, m.outcome])).toEqual([['idle', 'succeeded']]);
  });

  it("P7 (SPEC-CHG-07, FR-CHG-05, FR-CHG-19): DELETE puts the files of the revert back to their state before it, over the user's edits to them; other files keep the user's edits; DELETE and commit with nothing staged are 204 without an event; commit drops the messages from the boundary on and keeps the files", async () => {
    const { mock, sandbox } = await prepare();
    repo(sandbox.work, { 's.txt': 's0\n', 'u.txt': 'u0\n' });
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    const users: string[] = [];
    for (const n of ['1', '2']) {
      toolTurn(mock, `T${n}`, [
        { name: 'write', args: { path: `f${n}.txt`, content: `f${n}\n` } },
        { name: 'write', args: { path: 's.txt', content: `s${n}\n` } },
      ]);
      users.push(await send(instance, stream, id, `T${n}`));
    }
    const [u1, u2] = users as [string, string];
    const disk = () =>
      ['s.txt', 'f1.txt', 'f2.txt', 'u.txt'].map(
        (f) => read(join(sandbox.work, f))?.trim() ?? null,
      );
    const stage = () =>
      instance.api('POST', `/api/session/${id}/revert/stage`, { messageID: u2, files: true });

    expect((await stage()).status).toBe(200);
    expect(disk()).toEqual(['s1', 'f1', null, 'u0']);
    writeFileSync(join(sandbox.work, 's.txt'), 'user s\n');
    writeFileSync(join(sandbox.work, 'f2.txt'), 'user f2\n');
    writeFileSync(join(sandbox.work, 'u.txt'), 'user u\n');
    expect((await instance.api('DELETE', `/api/session/${id}/revert`)).status).toBe(204);
    expect(disk()).toEqual(['s2', 'f1', 'f2', 'user u']);
    // The stream lags behind the API (#41): count from after this clear's event.
    const first = await stream.waitFor(
      'cleared',
      (e) => e.type === 'session.revert.cleared' && e.data.sessionID === id,
    );

    const from = stream.events.indexOf(first) + 1;
    expect((await instance.api('DELETE', `/api/session/${id}/revert`)).status).toBe(204);
    expect((await instance.api('POST', `/api/session/${id}/revert/commit`)).status).toBe(204);

    expect((await stage()).status).toBe(200);
    expect((await instance.api('POST', `/api/session/${id}/revert/commit`)).status).toBe(204);
    const committed = await stream.waitFor(
      'committed',
      (e) => e.type === 'session.revert.committed' && e.data.sessionID === id,
      { from },
    );
    expect(committed.data).toEqual({ sessionID: id, to: u2 });
    // Only the stage and the commit since the two empty calls.
    expect(typesOf(stream, id, from).filter((type) => type.startsWith('session.revert.'))).toEqual([
      'session.revert.staged',
      'session.revert.committed',
    ]);
    expect(disk()).toEqual(['s1', 'f1', null, 'user u']);
    expect((await messages(instance, id)).map((m) => m.type)).toEqual([
      'user',
      'assistant',
      'assistant',
      'idle',
    ]);
    expect(await ids(instance, id, 'user')).toEqual([u1]);
    expect((await instance.api('GET', `/api/session/${id}`)).body.data).not.toHaveProperty(
      'revert',
    );
    expect(names(await changes(instance, id))).toEqual(['f1.txt', 's.txt']);
  });

  // #347: the extension does not wait for `session.revert.staged` before a send, so the probe runs
  // both ways. OpenCode stores the stage before it answers, and `Session.prompt` commits a stored
  // revert before it admits the prompt, so a prompt right after the answer commits it too; in 200
  // runs per tested version (50 of them on two busy CPUs) the model never saw the reverted turn.
  // The flake of #311 ("the request still held T2") was most likely the old check, which searched
  // the system prompt too: a later local failure had `T2` only in the sandbox path there
  // (`opencode-contract-6ZT2nP`). So the user messages are compared, and the other lines are
  // searched for the reverted turn by word (`T2`, its file `f2.txt`).
  it.each([
    { wait: true, when: 'once the stage is published' },
    { wait: false, when: 'right after the stage answers, without waiting for its event (#347)' },
  ])(
    'P7 (SPEC-CHG-07): a new prompt commits the staged revert before its turn starts, sent $when; the model sees no message from the boundary on',
    async ({ wait }) => {
      const { mock, sandbox } = await prepare();
      repo(sandbox.work, { 'keep.txt': 'keep\n' });
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      const id = (await createSession(instance, sandbox.work)).id as string;
      toolTurn(mock, 'T1', [{ name: 'write', args: { path: 'f1.txt', content: 'f1\n' } }]);
      await send(instance, stream, id, 'T1');
      toolTurn(mock, 'T2', [{ name: 'write', args: { path: 'f2.txt', content: 'f2\n' } }]);
      const u2 = await send(instance, stream, id, 'T2');
      const staging = stream.mark();
      const staged = await instance.api('POST', `/api/session/${id}/revert/stage`, {
        messageID: u2,
        files: true,
      });
      expect(staged.status).toBe(200);
      if (wait) {
        // The stream lags behind the API (#41): wait until the stage is published.
        await stream.waitFor(
          'session.revert.staged',
          (e) => e.type === 'session.revert.staged' && e.data.sessionID === id,
          { from: staging },
        );
        expect((await instance.api('GET', `/api/session/${id}`)).body.data.revert).toEqual(
          staged.body.data,
        );
      }
      const from = stream.mark();
      const u3 = await send(instance, stream, id, 'T3');
      const types = typesOf(stream, id, from);
      const request = mock.turns().find(fromUser('T3'));
      const history = transcript(request).filter((line) => !line.startsWith('system'));
      // Whole messages, tool calls included (the write of f2.txt is in no message's content).
      const messages = (request?.body.messages ?? [])
        .filter((message) => message.role !== 'system')
        .map((message) => JSON.stringify(message));
      const seen = JSON.stringify({ types, messages });
      expect(types.indexOf('session.revert.committed'), seen).toBeGreaterThan(-1);
      expect(types.indexOf('session.revert.committed'), seen).toBeLessThan(
        types.indexOf('session.execution.started'),
      );
      expect(
        eventsOf(stream, id, from).find((e) => e.type === 'session.revert.committed')?.data.to,
      ).toBe(u2);
      expect(
        history.filter((line) => line.startsWith('user')),
        seen,
      ).toEqual(['user: T1', 'user: T3']);
      expect(
        messages.some((line) => /\bT2\b|f2\.txt/.test(line)),
        seen,
      ).toBe(false);
      expect(read(join(sandbox.work, 'f2.txt'))).toBeNull();
      expect((await ids(instance, id, 'user')).at(-1)).toBe(u3);
      expect(await ids(instance, id, 'user')).not.toContain(u2);
    },
  );

  // #354: OpenCode checks that the session works only when a stage starts, then restores the files
  // with Git before it publishes the revert. A prompt it takes meanwhile is no revert yet: it
  // starts a turn on the history before the revert, and the stage lands after that turn (or under
  // it). OpenCode does not serialize the two, so the extension does (`RevertGate`). A `git` that
  // holds the stage's own Git call (`slow-git.ts`, `STAGE_RESTORE`) keeps the stage request
  // running until the test releases it, after the prompt's turn has reached the model: the window
  // is a state, not luck, and no sleep.
  it('P7 (SPEC-CHG-07, #354): a prompt sent while the stage request still runs starts its turn on the history before the revert, and the stage answers 200 under it', async () => {
    const { mock, sandbox } = await prepare();
    repo(sandbox.work, { 'keep.txt': 'keep\n' });
    const slow = slowGit(sandbox);
    const instance = await startOpencode({ binary, sandbox, env: slow.env });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    toolTurn(mock, 'T1', [{ name: 'write', args: { path: 'f1.txt', content: 'f1\n' } }]);
    const u1 = await send(instance, stream, id, 'T1');
    toolTurn(mock, 'T2', [{ name: 'write', args: { path: 'f2.txt', content: 'f2\n' } }]);
    const u2 = await send(instance, stream, id, 'T2');
    const from = stream.mark();
    slow.hold(STAGE_RESTORE);
    try {
      const staging = instance.api('POST', `/api/session/${id}/revert/stage`, {
        messageID: u2,
        files: true,
      });
      await eventually('the stage runs Git', () => (slow.held().length > 0 ? true : undefined));
      const sent = await instance.api('POST', `/api/session/${id}/prompt`, { text: 'T3' });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      await eventually('the model got T3 while the stage is held', () =>
        mock.turns().some(fromUser('T3')) ? true : undefined,
      );
      slow.release();
      const staged = await staging;
      expect(staged.status, JSON.stringify(staged.body)).toBe(200);
      expect(slow.held()).toHaveLength(1);
      await executionEnd(stream, id, { from });
      await stream.waitFor(
        'session.revert.staged',
        (e) => e.type === 'session.revert.staged' && e.data.sessionID === id,
        { from },
      );

      const types = typesOf(stream, id, from);
      const seen = JSON.stringify(types);
      // The turn started, and ended well, before the revert was published.
      expect(types.indexOf('session.execution.started'), seen).toBeGreaterThan(-1);
      expect(types.indexOf('session.execution.started'), seen).toBeLessThan(
        types.indexOf('session.revert.staged'),
      );
      expect(types, seen).toContain('session.execution.succeeded');
      // The model saw the turn that was reverted meanwhile.
      const history = transcript(mock.turns().find(fromUser('T3'))).filter(
        (line) => !line.startsWith('system'),
      );
      expect(
        history.filter((line) => line.startsWith('user')),
        JSON.stringify(history),
      ).toEqual(['user: T1', 'user: T2', 'user: T3']);
      // The stage's answer is the revert, and the new message sits after its boundary.
      expect(staged.body.data.messageID).toBe(u2);
      expect((await instance.api('GET', `/api/session/${id}`)).body.data.revert).toEqual(
        staged.body.data,
      );
      expect(await ids(instance, id, 'user')).toEqual([u1, u2, sent.body.data.id]);
      expect(read(join(sandbox.work, 'f2.txt'))).toBeNull();
    } finally {
      slow.release();
    }
  });

  it('P7 (SPEC-CHG-07): a staged revert survives an instance restart (record and files); a queued prompt to the idle session commits it', async () => {
    const { mock, sandbox } = await prepare();
    repo(sandbox.work, { 'keep.txt': 'keep\n' });
    const first = await startOpencode({ binary, sandbox });
    const stream = await first.events();
    const id = (await createSession(first, sandbox.work)).id as string;
    toolTurn(mock, 'T1', [{ name: 'write', args: { path: 'f1.txt', content: 'f1\n' } }]);
    const u1 = await send(first, stream, id, 'T1');
    const staged = await first.api('POST', `/api/session/${id}/revert/stage`, {
      messageID: u1,
      files: true,
    });
    expect(staged.status).toBe(200);
    await first.stop();

    const second = await startOpencode({ binary, sandbox });
    const stream2 = await second.events();
    expect((await second.api('GET', `/api/session/${id}`)).body.data.revert).toEqual(
      staged.body.data,
    );
    expect(read(join(sandbox.work, 'f1.txt'))).toBeNull();
    expect(await messages(second, id)).toHaveLength(4);

    const from = stream2.mark();
    const queued = await prompt(second, id, { text: 'QUEUED', delivery: 'queue' });
    expect(queued.delivery).toBe('queue');
    await executionEnd(stream2, id, { from });
    const types = typesOf(stream2, id, from);
    expect(types[0]).toBe('session.revert.committed');
    expect(types).toContain('session.execution.started');
    expect(await ids(second, id, 'user')).toEqual([queued.id]);
  });

  it('P7 (SPEC-CHG-07): a held item (left by a Stop) does not block a stage; steering it runs a turn that does not commit the revert, which stays staged', async () => {
    const { mock, sandbox } = await prepare();
    repo(sandbox.work, { 'keep.txt': 'keep\n' });
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    toolTurn(mock, 'T1', [{ name: 'write', args: { path: 'f1.txt', content: 'f1\n' } }]);
    const u1 = await send(instance, stream, id, 'T1');
    toolTurn(mock, 'T2', [{ name: 'write', args: { path: 'f2.txt', content: 'f2\n' } }]);
    const u2 = await send(instance, stream, id, 'T2');
    mock.script({ kind: 'hang', when: fromUser('T3') });
    const stopped = stream.mark();
    await prompt(instance, id, { text: 'T3' });
    await eventually('the model got T3', () =>
      mock.turns().some(fromUser('T3')) ? true : undefined,
    );
    const held = await prompt(instance, id, { text: 'HELD', delivery: 'queue' });
    await instance.api('POST', `/api/session/${id}/interrupt`);
    expect((await executionEnd(stream, id, { from: stopped })).type).toBe(
      'session.execution.interrupted',
    );
    await waitIdle(instance, id);
    mock.release();

    const staged = await instance.api('POST', `/api/session/${id}/revert/stage`, {
      messageID: u2,
      files: true,
    });
    expect(staged.status).toBe(200);
    expect(read(join(sandbox.work, 'f2.txt'))).toBeNull();
    const from = stream.mark();
    expect(
      (
        await instance.api('PATCH', `/api/session/${id}/inbox/${held.id as string}`, {
          delivery: 'steer',
        })
      ).status,
    ).toBe(204);
    expect((await executionEnd(stream, id, { from })).type).toBe('session.execution.succeeded');
    await waitIdle(instance, id);
    expect(typesOf(stream, id, from)).not.toContain('session.revert.committed');
    expect((await instance.api('GET', `/api/session/${id}`)).body.data.revert).toEqual(
      staged.body.data,
    );
    expect(await ids(instance, id, 'user')).toEqual([u1, u2, expect.any(String), held.id]);
    const request = transcript(mock.turns().find(fromUser('HELD')));
    // The model sees the messages after the boundary (T2), the files stay reverted.
    expect(request.filter((line) => line.startsWith('user'))).toEqual([
      'user: T1',
      'user: T2',
      'user: T3',
      'user: HELD',
    ]);
    expect(read(join(sandbox.work, 'f2.txt'))).toBeNull();
  });

  // ---------------------------------------------------------------------------------------------
  // P9: synthetic messages
  // ---------------------------------------------------------------------------------------------

  it("P9 (SPEC-CHG-05): synthetic {text, resume: false} on an idle session is held in the inbox (synthetic, steer) and starts no turn; the next prompt's request carries it once, before the prompt, and so do later requests; resume true or absent starts a turn; while busy it joins the running turn; 10,000, 262,144 and 1,000,000 characters are taken", async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    await send(instance, stream, id, 'FIRST');
    const count = (request: LoggedRequest | undefined, marker: string) =>
      (request?.text.split(marker).length ?? 1) - 1;

    const from = stream.mark();
    const held = await instance.api('POST', `/api/session/${id}/synthetic`, {
      text: 'NOTE-ONE',
      resume: false,
    });
    expect(held).toEqual({
      status: 200,
      body: {
        data: {
          id: expect.stringMatching(/^msg_/),
          sessionID: id,
          time: { created: expect.any(Number) },
          type: 'synthetic',
          payload: { text: 'NOTE-ONE' },
          delivery: 'steer',
        },
      },
    });
    await stream.waitFor(
      'enqueued',
      (e) => e.type === 'session.inbox.enqueued' && e.data.sessionID === id,
      { from },
    );
    await sleep(1000);
    expect(typesOf(stream, id, from)).toEqual(['session.inbox.enqueued']);
    expect(
      ((await instance.api('GET', `/api/session/${id}/inbox`)).body.data as any[]).map((i) => i.id),
    ).toEqual([held.body.data.id]);
    expect((await messages(instance, id)).map((m) => m.type)).not.toContain('synthetic');

    await send(instance, stream, id, 'SECOND');
    const second = mock.turns().find(fromUser('SECOND'));
    expect(count(second, 'NOTE-ONE')).toBe(1);
    expect(transcript(second).slice(-2)).toEqual(['user: NOTE-ONE', 'user: SECOND']);
    expect((await messages(instance, id)).map((m) => m.type)).toContain('synthetic');
    await send(instance, stream, id, 'THIRD');
    expect(count(mock.turns().find(fromUser('THIRD')), 'NOTE-ONE')).toBe(1);

    for (const resume of [true, undefined]) {
      const before = stream.mark();
      const requests = mock.turns().length;
      const text = `NOTE-${String(resume)}`;
      await instance.api('POST', `/api/session/${id}/synthetic`, { text, resume });
      expect((await executionEnd(stream, id, { from: before })).type).toBe(
        'session.execution.succeeded',
      );
      await waitIdle(instance, id);
      expect(mock.turns().length - requests).toBe(1);
      expect(transcript(mock.turns().at(-1)).at(-1)).toBe(`user: ${text}`);
    }

    // Busy: the note joins the running turn at its next step.
    let releaseStep = () => {};
    const stepMayEnd = new Promise<void>((resolve) => {
      releaseStep = resolve;
    });
    mock.script({
      kind: 'tools',
      when: both(fromUser('BUSY'), notAfterTool),
      calls: [{ name: 'read', args: { path: '.' } }],
      after: stepMayEnd,
    });
    const busyFrom = stream.mark();
    await prompt(instance, id, { text: 'BUSY' });
    await eventually('the model got BUSY', () =>
      mock.turns().some(fromUser('BUSY')) ? true : undefined,
    );
    const requests = mock.turns().length;
    expect(
      (
        await instance.api('POST', `/api/session/${id}/synthetic`, {
          text: 'NOTE-BUSY',
          resume: false,
        })
      ).status,
    ).toBe(200);
    releaseStep();
    await executionEnd(stream, id, { from: busyFrom });
    await waitIdle(instance, id);
    expect(mock.turns().length - requests).toBe(1);
    expect(count(mock.turns().at(-1), 'NOTE-BUSY')).toBe(1);
    expect(
      typesOf(stream, id, busyFrom).filter((type) => type === 'session.execution.started'),
    ).toHaveLength(1);

    for (const size of [10_000, 262_144, 1_000_000]) {
      const result = await instance.api('POST', `/api/session/${id}/synthetic`, {
        text: 'L'.repeat(size),
        resume: false,
      });
      expect(result.status, String(size)).toBe(200);
      expect(result.body.data.payload.text).toHaveLength(size);
    }
  });

  // ---------------------------------------------------------------------------------------------
  // P10: events and formatters
  // ---------------------------------------------------------------------------------------------

  it('P10 (F6, SPEC-CHG-08): filesystem.changed comes only for files watched with fs/watch: a write by the write tool, the shell or another process gives `change`, a removal `unlink`, with the absolute path and the location; unwatched files give nothing', async () => {
    const { mock, sandbox } = await prepare();
    repo(sandbox.work, { 'w.txt': 'w0\n', 's.txt': 's0\n' });
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    const changed = (from: number) =>
      stream.events.slice(from).filter((event) => event.type === 'filesystem.changed');

    const unwatched = stream.mark();
    toolTurn(mock, 'NOWATCH', [
      { name: 'write', args: { path: 'w.txt', content: 'w1\n' } },
      { name: 'shell', args: { command: 'echo s1 > s.txt' } },
    ]);
    await send(instance, stream, id, 'NOWATCH');
    writeFileSync(join(sandbox.work, 'w.txt'), 'other\n');
    await sleep(1500);
    expect(changed(unwatched)).toEqual([]);

    const location = `location[directory]=${encodeURIComponent(sandbox.work)}`;
    for (const path of ['w.txt', 's.txt']) {
      expect(
        (await instance.api('POST', `/api/experimental/fs/watch?${location}`, { path })).status,
      ).toBe(204);
    }
    const watched = stream.mark();
    toolTurn(mock, 'WATCH', [
      { name: 'write', args: { path: 'w.txt', content: 'w2\n' } },
      { name: 'shell', args: { command: 'echo s2 > s.txt' } },
    ]);
    await send(instance, stream, id, 'WATCH');
    // The watcher reports in its own time: the order is not the order of the writes, and one
    // write may come twice. Compare the distinct {file, event} pairs, after a bounded wait.
    const seen = (from: number) =>
      [
        ...new Set(
          changed(from).map(
            (e) => `${(e.data as { event: string }).event} ${(e.data as { file: string }).file}`,
          ),
        ),
      ].sort();
    const pair = (file: string, kind: string) => `${kind} ${join(sandbox.work, file)}`;
    const settle = async (what: string, from: number, expected: string[]) => {
      await eventually(what, () =>
        expected.every((entry) => seen(from).includes(entry)) ? true : undefined,
      );
      await sleep(500);
      expect(seen(from)).toEqual([...expected].sort());
    };
    await settle('both changes', watched, [pair('w.txt', 'change'), pair('s.txt', 'change')]);
    for (const e of changed(watched)) expect(e.location).toEqual({ directory: sandbox.work });

    const other = stream.mark();
    writeFileSync(join(sandbox.work, 'w.txt'), 'by another process\n');
    writeFileSync(join(sandbox.work, 'new.txt'), 'unwatched\n');
    rmSync(join(sandbox.work, 's.txt'));
    await settle('the other write and the removal', other, [
      pair('w.txt', 'change'),
      pair('s.txt', 'unlink'),
    ]);
  });

  it("P10 (SPEC-CHG-09): a formatter's changes are in the turn diff and in the edit call's metadata; the write call has no metadata to compare", async () => {
    const { mock, sandbox } = await prepare({
      config: {
        formatter: {
          upper: {
            command: ['sh', '-c', 'tr a-z A-Z < "$0" > "$0.tmp" && mv "$0.tmp" "$0"', '$FILE'],
            extensions: ['.fmt'],
          },
        },
      },
    });
    repo(sandbox.work, { 'x.fmt': 'x\n' });
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    toolTurn(mock, 'FORMAT', [
      { name: 'write', args: { path: 'new.fmt', content: 'hello\n' } },
      { name: 'edit', args: { path: 'x.fmt', oldString: 'x', newString: 'y' } },
    ]);
    await send(instance, stream, id, 'FORMAT');
    expect(read(join(sandbox.work, 'new.fmt'))).toBe('HELLO\n');
    expect(read(join(sandbox.work, 'x.fmt'))).toBe('Y\n');
    const diff = await changes(instance, id);
    expect(diff.map((entry) => [entry.file, body(entry.patch).join('|')])).toEqual([
      ['new.fmt', '+HELLO'],
      ['x.fmt', '-x|+Y'],
    ]);
    const [write, edit] = await toolParts(instance, id);
    expect(write.state.metadata).toEqual({ truncated: false });
    expect(body(edit.state.metadata.files[0].patch)).toEqual(['-x', '+Y']);
  });

  // ---------------------------------------------------------------------------------------------
  // P12: metadata size
  // ---------------------------------------------------------------------------------------------

  it.each([100_000, 1_000_000, 10_000_000])(
    'P12 (decision 5, SPEC-CHG-11): PATCH with metadata of %i bytes is 204; the event and GET carry the whole object',
    async (size) => {
      const { sandbox } = await prepare();
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      const id = (await createSession(instance, sandbox.work)).id as string;
      const metadata = { other: { kept: true }, vscodeExt: { review: 'r'.repeat(size) } };
      const from = stream.mark();
      expect((await instance.api('PATCH', `/api/session/${id}`, { metadata })).status).toBe(204);
      const event = await stream.waitFor(
        'session.metadata.updated',
        (e) => e.type === 'session.metadata.updated' && e.data.sessionID === id,
        { from, ms: 30_000 },
      );
      expect(event.data.metadata).toEqual(metadata);
      expect((await instance.api('GET', `/api/session/${id}`)).body.data.metadata).toEqual(
        metadata,
      );
    },
  );

  // #417: the two 64 MiB calls of the probe below (the PATCH, the GET that reads it back). On the
  // spark the GET took 6 to 13 s (the PATCH 0.5 s); a loaded CI runner went past the harness's
  // default 30 s. 60 s each, and 180 s for the test: both calls at their limit plus setup and the
  // event still fit, so a slow runner shows as the call's TimeoutError, not the test's.
  const LARGE_CALL = { timeoutMs: 60_000 };

  // #343: the largest write OpenCode takes. It sets no limit of its own: 64 MiB, twice what the
  // extension's event stream takes in one message (`MAX_SSE_BYTES`), is 204 and comes back whole
  // (by hand also 140 MB and 300 MB). The event carries the whole object too, so the extension's
  // parser ends the stream on it (`SseLimitError`): that, not OpenCode, bounds the metadata, and
  // the budget of the task records (`MAX_TASKS_CHARS`, an eighth of it) is set from it.
  it(`P12 (#343, SPEC-CHG-06): PATCH with metadata of ${String(2 * MAX_SSE_BYTES)} characters is 204 and GET carries it whole; its event comes whole and is past what the extension's event stream takes`, async () => {
    const { sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const id = (await createSession(instance, sandbox.work)).id as string;
    const metadata = {
      other: { kept: true },
      vscodeExt: { review: 'r'.repeat(2 * MAX_SSE_BYTES) },
    };
    // The raw stream, through the extension's parser and one without a limit (the harness's
    // reader is not made for a message of this size).
    const controller = new AbortController();
    const authorization = `Basic ${Buffer.from(`opencode:${instance.password}`).toString('base64')}`;
    const response = await fetch(`${instance.url}/api/event`, {
      headers: { authorization, accept: 'text/event-stream' },
      signal: controller.signal,
    });
    const body = response.body;
    if (!response.ok || !body) throw new Error(`GET /api/event: HTTP ${String(response.status)}`);
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const extension = new SseParser();
    const whole = new SseParser(Number.MAX_SAFE_INTEGER);
    let refused: unknown;
    const updated = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) throw new Error('the event stream ended');
        const text = decoder.decode(value, { stream: true });
        if (refused === undefined) {
          try {
            extension.push(text);
          } catch (error) {
            refused = error;
          }
        }
        for (const message of whole.push(text)) {
          // Small events (the session's creation, heartbeats) are not it.
          if (message.data.length < MAX_SSE_BYTES) continue;
          const type = (JSON.parse(message.data) as { type?: unknown }).type;
          if (type === 'session.metadata.updated') return message.data;
        }
      }
    })();
    void updated.catch(() => undefined);
    try {
      const patched = await instance.api('PATCH', `/api/session/${id}`, { metadata }, LARGE_CALL);
      expect(patched.status).toBe(204);
      const data = await updated;
      expect(data.length).toBeGreaterThan(MAX_SSE_BYTES);
      expect(refused).toBeInstanceOf(SseLimitError);
      const event = JSON.parse(data) as { data: { sessionID: string; metadata: unknown } };
      expect(event.data.sessionID).toBe(id);
      expect(event.data.metadata).toEqual(metadata);
    } finally {
      controller.abort();
    }
    const read = await instance.api('GET', `/api/session/${id}`, undefined, LARGE_CALL);
    expect(read.body.data.metadata).toEqual(metadata);
  }, 180_000);
});

/** The last user message of a model request as text. */
function lastUserText(request: LoggedRequest | undefined): string {
  const content = request?.body.messages
    ?.filter((message) => message.role === 'user')
    .at(-1)?.content;
  return typeof content === 'string' ? content : JSON.stringify(content);
}
