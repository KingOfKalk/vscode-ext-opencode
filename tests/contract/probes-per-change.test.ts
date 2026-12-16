// Probes for review mode "per change" of v0.7.0 (#356, part of #18): what an edit permission
// request carries (P1), what the replies do (P2), how the rules of the config, the agent and the
// session combine for the edit tools (P3), children (P4), an agent switch (P5), revert, Stop and
// delete (P6) and two clients (P7). The rules (#357) and the review cards (#358) build on what these
// pin; docs/specs/permissions-modes.md ("OpenCode semantics") and docs/specs/changes-review.md
// ("Settled by the probes (v0.7.0, #356)") name each result with its test. FR-CHG-21, FR-PERM-09,
// FR-CHG-15.1, FR-CHG-17.2.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanUp,
  createSession,
  eventually,
  eventsOf,
  type EventStream,
  executionEnd,
  type Instance,
  MODEL,
  type OpenCodeEvent,
  prepare,
  prompt,
  PROVIDER,
  type Sandbox,
  startOpencode,
} from './harness';
import {
  afterTool,
  both,
  containing,
  fromUser,
  type LoggedRequest,
  type MockLlm,
  notAfterTool,
  subagentCall,
  type ToolCall,
} from './mock-llm';
import { gate, git, record, repo, settle } from './subagents';
import { atLeast, TARGETS } from './versions';

afterEach(cleanUp);

/** A rule of the `permissions` list (user config, agent or session). */
const rule = (action: string, resource: string, effect: 'allow' | 'ask' | 'deny') => ({
  action,
  resource,
  effect,
});
/** The session rule review mode "per change" builds on: every edit asks. */
const ASK_EDITS = [rule('edit', '*', 'ask')];

const edit = (path: string, oldString: string, newString: string, replaceAll?: boolean) => ({
  name: 'edit',
  args: { path, oldString, newString, ...(replaceAll === undefined ? {} : { replaceAll }) },
});
const write = (path: string, content: string): ToolCall => ({
  name: 'write',
  args: { path, content },
});
const patch = (...lines: string[]): ToolCall => ({
  name: 'patch',
  args: { patchText: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') },
});
const shell = (command: string): ToolCall => ({ name: 'shell', args: { command } });
const read = (path: string): ToolCall => ({ name: 'read', args: { path } });

/** A model ID that gets the `patch` tool instead of `edit` and `write` (`probes-review` P1, P11). */
const PATCH_MODEL = 'gpt-5-mock';
const patchModel = { model: { providerID: PROVIDER, id: PATCH_MODEL } };

/** A formatter that upper-cases `.fmt` files (`probes-review` P10). */
const UPPER = {
  formatter: {
    upper: {
      command: ['sh', '-c', 'tr a-z A-Z < "$0" > "$0.tmp" && mv "$0.tmp" "$0"', '$FILE'],
      extensions: ['.fmt'],
    },
  },
};

/** The jsdiff header of an edit tool's patch for `file`. */
const header = (file: string) => `Index: ${file}\n${'='.repeat(67)}\n--- ${file}\n+++ ${file}\n`;

/** A FileDiff of a one-line change of `file`. */
const oneLine = (file: string, from: string, to: string, path = file) => ({
  file,
  status: 'modified',
  additions: 1,
  deletions: 1,
  patch: `${header(path)}@@ -1,1 +1,1 @@\n-${from}\n+${to}\n`,
});

/** The changed lines of a patch (no headers, no context). */
const changed = (patch: string) =>
  patch.split('\n').filter((line) => /^[-+]/.test(line) && !/^(---|\+\+\+) /.test(line));

const hunks = (patch: string) => patch.split('\n').filter((line) => line.startsWith('@@'));

const lines = (count: number, word: string) =>
  Array.from({ length: count }, (_, i) => `${word} ${String(i + 1)}`).join('\n') + '\n';

/** What happened to one tool call of a step: its request, its success or its failure. */
interface Call {
  id: string;
  input: any;
  request?: any;
  success?: any;
  failed?: any;
}

/** The calls of a session from stream index `from` on, in the order the model sent them. */
function callsOf(stream: EventStream, sessionID: string, from: number): Call[] {
  const events = eventsOf(stream, sessionID, from);
  const find = (type: string, id: string, key: (event: OpenCodeEvent) => unknown) =>
    events.find((event) => event.type === type && key(event) === id)?.data;
  return events
    .filter((event) => event.type === 'session.tool.input.started')
    .map((event) => {
      const id = event.data.id as string;
      return {
        id,
        input: find('session.tool.called', id, (e) => e.data.id)?.input,
        request: find('permission.asked', id, (e) => e.data.source?.id),
        success: find('session.tool.success', id, (e) => e.data.id),
        failed: find('session.tool.failed', id, (e) => e.data.id),
      };
    });
}

/** Waits until each of `n` calls asked or ended. */
const settled = (stream: EventStream, sessionID: string, from: number, n: number) =>
  eventually(`each of ${String(n)} calls asks or ends`, () => {
    const found = callsOf(stream, sessionID, from);
    return found.length >= n && found.every((call) => call.request || call.success || call.failed)
      ? found
      : undefined;
  });

/**
 * `ask`, `allow` (ran without a request) or `deny` (failed without one, `permission.rejected`);
 * else the failure's message.
 */
const decision = (call: Call) =>
  call.request
    ? 'ask'
    : call.success
      ? 'allow'
      : call.failed?.error?.type === 'permission.rejected'
        ? 'deny'
        : `failed: ${String(call.failed?.error?.message)}`;

/** The failure of a call whose tool a deny of every resource took off the model's list. */
const NO_EDIT_TOOL =
  'failed: No tool named "edit" is currently available. Please use a tool from the available tool list.';

/**
 * Sends `marker`; the model calls `calls` in one step and answers "Done." after the results.
 * Resolves once every call asked or ended, with the stream index the turn started at.
 */
async function step(
  instance: Instance,
  stream: EventStream,
  mock: MockLlm,
  sessionID: string,
  marker: string,
  calls: ToolCall[],
): Promise<{ from: number; calls: Call[] }> {
  mock.script(
    { kind: 'tools', when: both(fromUser(marker), notAfterTool), calls },
    { kind: 'text', when: both(fromUser(marker), afterTool), text: 'Done.' },
  );
  const from = stream.mark();
  await prompt(instance, sessionID, { text: marker });
  return { from, calls: await settled(stream, sessionID, from, calls.length) };
}

const reply = (instance: Instance, request: any, body: Record<string, unknown>) =>
  instance.api(
    'POST',
    `/api/session/${request.sessionID as string}/permission/${request.id as string}/reply`,
    body,
  );

const pending = async (instance: Instance) =>
  (await instance.api('GET', '/api/permission/request')).body.data as any[];

const interrupt = (instance: Instance, sessionID: string) =>
  instance.api('POST', `/api/session/${sessionID}/interrupt`);

/** The texts of the tool results of a model request. */
const toolResults = (request: LoggedRequest | undefined) =>
  (request?.body.messages ?? [])
    .filter((message) => message.role === 'tool')
    .map((message) =>
      typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
    );

const text = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : null);

/** Adds PATCH_MODEL to the mock provider of the user config (the default model stays). */
function addPatchModel(sandbox: Sandbox): void {
  const file = join(sandbox.config, 'opencode', 'opencode.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  // Room for two tool results of 262,144 characters in one request.
  config.providers[PROVIDER].models[MODEL].limit.context = 1_000_000;
  config.providers[PROVIDER].models[PATCH_MODEL] = config.providers[PROVIDER].models[MODEL];
  writeFileSync(file, JSON.stringify(config, null, 2));
}

/** Writes `entries` (relative to the workspace), creating folders. */
function files(sandbox: Sandbox, entries: Record<string, string | Buffer>): void {
  for (const [name, content] of Object.entries(entries)) {
    mkdirSync(join(sandbox.work, name, '..'), { recursive: true });
    writeFileSync(join(sandbox.work, name), content);
  }
}

const NOT_UTF8 = (path: string) =>
  `failed: Unable to edit ${path}: file is not valid UTF-8. It was left unchanged because rewriting it as text would replace every byte that is not UTF-8 with U+FFFD; change it with a tool that preserves its bytes, or convert it to UTF-8 first`;

describe.each(TARGETS)('OpenCode $version', ({ binary, version }) => {
  async function start(config: Record<string, unknown> = {}) {
    const { mock, sandbox } = await prepare({ config });
    addPatchModel(sandbox);
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    return { mock, sandbox, instance, stream };
  }

  // ---------------------------------------------------------------------------------------------
  // P1: what a request carries; P2: `once`
  // ---------------------------------------------------------------------------------------------

  it('P1, P2 (SPEC-CHG-01, SPEC-CHG-09 AC-1): an edit or write request carries the change as `metadata.files`, the jsdiff FileDiff its call result has, before anything is written; a file that is not UTF-8 fails before it asks; `once` writes right after the reply', async () => {
    const { mock, sandbox, instance, stream } = await start(UPPER);
    const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const before: Record<string, string | Buffer> = {
      'one.txt': 'alpha\n',
      'rep.txt': 'x\n-\nx\n-\nx\n',
      'big10k.txt': lines(10_000, 'line'),
      'big50k.txt': lines(50_000, 'row'),
      'crlf.txt': 'a\r\nb\r\n',
      'nonl.txt': 'x',
      'miss.txt': 'here\n',
      'twice.txt': 'dup\ndup\n',
      'x.fmt': 'x\n',
      'old.txt': 'old\n',
      'latin1.txt': latin1,
      'latin1-w.txt': latin1,
      'bin.png': png,
    };
    files(sandbox, before);
    const mb = `${'m'.repeat(1023)}\n`.repeat(1024);
    const session = await createSession(instance, sandbox.work, { permissions: ASK_EDITS });
    const calls = [
      edit('one.txt', 'alpha', 'beta'),
      edit('rep.txt', 'x', 'y', true),
      edit('big10k.txt', 'line 5000\n', 'LINE 5000\n'),
      edit('big50k.txt', 'row 25000\n', 'ROW 25000\n'),
      edit('crlf.txt', 'b', 'B'),
      edit('nonl.txt', 'x', 'y'),
      edit('miss.txt', 'absent', 'gone'),
      edit('twice.txt', 'dup', 'one'),
      edit('x.fmt', 'x', 'y'),
      write('new.txt', 'new\n'),
      write('old.txt', 'overwritten\n'),
      write('mb.txt', mb),
      write('new.fmt', 'hello\n'),
      edit('latin1.txt', 'caf', 'CAF'),
      write('latin1-w.txt', 'utf8\n'),
      edit('bin.png', 'PNG', 'png'),
    ];
    const { from, calls: found } = await step(instance, stream, mock, session.id, 'EDITS', calls);
    const of = (path: string) => found.find((call) => call.input.path === path)!;
    const meta = (path: string) => of(path).request?.metadata;
    expect(found.map((call) => [call.input.path, decision(call)])).toEqual(
      calls.map((call) => {
        const path = call.args.path as string;
        return [path, path === 'latin1.txt' || path === 'bin.png' ? NOT_UTF8(path) : 'ask'];
      }),
    );
    // Every request of the step: action `edit`, the relative path, `save` `*`, the step's message.
    const messageID = of('one.txt').request.source.messageID as string;
    for (const call of found.filter((each) => each.request)) {
      expect(call.request).toMatchObject({
        id: expect.stringMatching(/^per_/),
        sessionID: session.id,
        action: 'edit',
        resources: [call.input.path],
        save: ['*'],
        source: { type: 'tool', messageID, id: call.id },
      });
      // No `metadata` where the edit cannot apply (no match, two matches without replaceAll).
      expect(Object.keys(call.request).sort()).toEqual(
        ['miss.txt', 'twice.txt'].includes(call.input.path)
          ? ['action', 'id', 'resources', 'save', 'sessionID', 'source']
          : ['action', 'id', 'metadata', 'resources', 'save', 'sessionID', 'source'],
      );
    }
    expect(meta('one.txt')).toEqual({ files: [oneLine('one.txt', 'alpha', 'beta')] });
    expect(meta('rep.txt')).toEqual({
      files: [
        {
          file: 'rep.txt',
          status: 'modified',
          additions: 3,
          deletions: 3,
          patch: `${header('rep.txt')}@@ -1,5 +1,5 @@\n-x\n+y\n -\n-x\n+y\n -\n-x\n+y\n`,
        },
      ],
    });
    for (const [path, at, from_, to] of [
      ['big10k.txt', '@@ -4996,9 +4996,9 @@', 'line 5000', 'LINE 5000'],
      ['big50k.txt', '@@ -24996,9 +24996,9 @@', 'row 25000', 'ROW 25000'],
    ] as const) {
      const [file] = meta(path).files;
      expect(file).toMatchObject({ file: path, status: 'modified', additions: 1, deletions: 1 });
      expect(hunks(file.patch)).toEqual([at]);
      expect(changed(file.patch)).toEqual([`-${from_}`, `+${to}`]);
    }
    expect(meta('crlf.txt').files[0].patch).toBe(
      `${header('crlf.txt')}@@ -1,2 +1,2 @@\n a\r\n-b\r\n+B\r\n`,
    );
    expect(meta('nonl.txt').files[0].patch).toBe(
      `${header('nonl.txt')}@@ -1,1 +1,1 @@\n-x\n\\ No newline at end of file\n+y\n\\ No newline at end of file\n`,
    );
    expect(meta('x.fmt')).toEqual({ files: [oneLine('x.fmt', 'x', 'y')] });
    const added = (file: string, body: string, additions = 1) => ({
      file,
      status: 'added',
      additions,
      deletions: 0,
      patch: `${header(file)}@@ -0,0 +1,${String(additions)} @@\n${body}`,
    });
    expect(meta('new.txt')).toEqual({ files: [added('new.txt', '+new\n')] });
    expect(meta('new.fmt')).toEqual({ files: [added('new.fmt', '+hello\n')] });
    expect(meta('old.txt')).toEqual({ files: [oneLine('old.txt', 'old', 'overwritten')] });
    // A write over a file that is not UTF-8 asks; its "before" has U+FFFD for the byte.
    expect(meta('latin1-w.txt')).toEqual({
      files: [oneLine('latin1-w.txt', 'caf�', 'utf8')],
    });
    // 1 MiB in one request: the whole file as one hunk.
    const [big] = meta('mb.txt').files;
    expect(big).toMatchObject({ file: 'mb.txt', status: 'added', additions: 1024, deletions: 0 });
    expect(big.patch.length).toBeGreaterThan(mb.length + 1024);
    // Nothing written while held.
    for (const [name, content] of Object.entries(before)) {
      expect(readFileSync(join(sandbox.work, name))).toEqual(
        Buffer.isBuffer(content) ? content : Buffer.from(content),
      );
    }
    for (const name of ['new.txt', 'mb.txt', 'new.fmt']) {
      expect(existsSync(join(sandbox.work, name))).toBe(false);
    }

    // `once`, one by one: each call ends right after its reply.
    for (const call of found.filter((each) => each.request)) {
      const mark = stream.mark();
      expect((await reply(instance, call.request, { decision: 'once' })).status).toBe(204);
      const ended = await stream.waitFor(
        `the call of ${String(call.input.path)} ends`,
        (event) =>
          (event.type === 'session.tool.success' || event.type === 'session.tool.failed') &&
          event.data.id === call.id,
        { from: mark, ms: 30_000 },
      );
      const replied = eventsOf(stream, session.id, mark).findIndex(
        (event) => event.type === 'permission.replied' && event.data.requestID === call.request.id,
      );
      expect(replied).toBeGreaterThanOrEqual(0);
      expect(replied).toBeLessThan(eventsOf(stream, session.id, mark).indexOf(ended));
    }
    expect((await executionEnd(stream, session.id, { from, ms: 30_000 })).type).toBe(
      'session.execution.succeeded',
    );
    const after = callsOf(stream, session.id, from);
    const result = (path: string) => after.find((call) => call.input.path === path)!;
    // The call result's diff is the request's, unless a formatter changed the file.
    for (const path of ['one.txt', 'rep.txt', 'big10k.txt', 'big50k.txt', 'crlf.txt', 'nonl.txt']) {
      expect(result(path).success.metadata).toEqual({ files: meta(path).files, truncated: false });
    }
    expect(changed(meta('x.fmt').files[0].patch)).toEqual(['-x', '+y']);
    expect(changed(result('x.fmt').success.metadata.files[0].patch)).toEqual(['-x', '+Y']);
    // A write call's result has no diff to compare (`probes-review` P10, P11).
    for (const path of ['new.txt', 'old.txt', 'mb.txt', 'new.fmt', 'latin1-w.txt']) {
      expect(result(path).success.metadata).toEqual({ truncated: false });
    }
    expect(result('miss.txt').failed.error).toEqual({
      type: 'tool.execution',
      message:
        'Could not find oldString in miss.txt. It must match exactly, including whitespace and indentation.',
    });
    expect(result('twice.txt').failed.error.message).toMatch(/^Found 2 matches for oldString/);
    expect(text(join(sandbox.work, 'one.txt'))).toBe('beta\n');
    expect(text(join(sandbox.work, 'new.fmt'))).toBe('HELLO\n');
    expect(text(join(sandbox.work, 'latin1-w.txt'))).toBe('utf8\n');
    expect(text(join(sandbox.work, 'mb.txt'))).toBe(mb);
  }, 120_000);

  it('P1 (SPEC-CHG-01): a file outside the folder: with the default rules one `edit` request with the absolute path; with an `external_directory` rule that asks, that request comes first and the `edit` request after its answer', async () => {
    const { mock, sandbox, instance, stream } = await start();
    const outside = join(sandbox.root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'o.txt'), 'o\n');
    writeFileSync(join(outside, 'q.txt'), 'q\n');
    const session = await createSession(instance, sandbox.work, { permissions: ASK_EDITS });
    const path = join(outside, 'o.txt');
    let turn = await step(instance, stream, mock, session.id, 'OUTSIDE', [edit(path, 'o', 'p')]);
    expect(turn.calls[0]!.request).toMatchObject({
      action: 'edit',
      resources: [path],
      save: ['*'],
      metadata: { files: [oneLine(path, 'o', 'p')] },
    });
    await reply(instance, turn.calls[0]!.request, { decision: 'once' });
    await executionEnd(stream, session.id, { from: turn.from });
    expect(text(path)).toBe('p\n');

    await instance.api('PATCH', `/api/session/${session.id as string}`, {
      permissions: [rule('external_directory', '*', 'ask'), ...ASK_EDITS],
    });
    const other = join(outside, 'q.txt');
    turn = await step(instance, stream, mock, session.id, 'EXTERNAL', [edit(other, 'q', 'r')]);
    const first = turn.calls[0]!.request;
    expect((await reply(instance, first, { decision: 'once' })).status).toBe(204);
    const second = (
      await stream.waitFor(
        'the edit request',
        (e) => e.type === 'permission.asked' && e.data.id !== first.id,
        { from: turn.from },
      )
    ).data;
    expect(Object.keys(first).sort()).toEqual([
      'action',
      'id',
      'resources',
      'save',
      'sessionID',
      'source',
    ]);
    expect(first).toMatchObject({
      action: 'external_directory',
      resources: [join(outside, '*')],
      save: [join(outside, '*')],
    });
    expect(second).toMatchObject({
      action: 'edit',
      resources: [other],
      save: ['*'],
      metadata: { files: [oneLine(other, 'q', 'r')] },
      source: first.source,
    });
    await reply(instance, second, { decision: 'once' });
    await executionEnd(stream, session.id, { from: turn.from });
    expect(text(other)).toBe('r\n');
  });

  it('P1, P2 (SPEC-CHG-01, SPEC-CHG-09 AC-2): a `patch` request names every file of the call in `resources` (a move both names) and carries `metadata` {filepath, diff, files} with the FileDiffs of its result; 0, 1, 5 and 50 files; a reject with a message reaches the model', async () => {
    const { mock, sandbox, instance, stream } = await start(UPPER);
    const many = (dir: string, n: number) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [`${dir}/f${String(i + 1)}.txt`, 'n\n']),
      );
    files(sandbox, {
      'p.txt': 'one\ntwo\nthree\n',
      'del.txt': 'del\n',
      'mv.txt': 'move me\n',
      'z.fmt': 'z\n',
      ...many('one', 1),
      ...many('five', 5),
      ...many('fifty', 50),
    });
    const names = (dir: string, n: number) =>
      Array.from({ length: n }, (_, i) => `${dir}/f${String(i + 1)}.txt`);
    const update = (dir: string, n: number) =>
      names(dir, n).flatMap((name) => [`*** Update File: ${name}`, '@@', '-n', '+N']);
    const session = await createSession(instance, sandbox.work, {
      permissions: ASK_EDITS,
      ...patchModel,
    });
    const calls = [
      patch(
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
      ),
      patch(...update('one', 1)),
      patch(...update('five', 5)),
      patch(...update('fifty', 50)),
      patch('*** Update File: z.fmt', '@@', '-z', '+y'),
      patch(),
    ];
    const { from, calls: found } = await step(instance, stream, mock, session.id, 'PATCH', calls);
    expect(found.map(decision)).toEqual([
      'ask',
      'ask',
      'ask',
      'ask',
      'ask',
      'failed: patch rejected: empty patch',
    ]);
    const abs = (file: string) => join(sandbox.work, file);
    const entry = (file: string, status: string, body: string, from_ = file) => {
      const [a, d] = [(body.match(/^\+/gm) ?? []).length, (body.match(/^-/gm) ?? []).length];
      return { file, status, additions: a, deletions: d, patch: `${header(abs(from_))}${body}` };
    };
    const mixed = [
      entry('p.txt', 'modified', '@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n'),
      entry('added.txt', 'added', '@@ -0,0 +1,1 @@\n+added\n'),
      entry('del.txt', 'deleted', '@@ -1,1 +0,0 @@\n-del\n'),
      // A move: one entry under the new name, headed by the old path.
      entry('moved.txt', 'modified', '@@ -1,1 +1,1 @@\n-move me\n+moved\n', 'mv.txt'),
    ];
    const [request] = [found[0]!.request];
    expect(Object.keys(request).sort()).toEqual([
      'action',
      'id',
      'metadata',
      'resources',
      'save',
      'sessionID',
      'source',
    ]);
    expect(request).toMatchObject({
      action: 'edit',
      resources: ['p.txt', 'added.txt', 'del.txt', 'mv.txt', 'moved.txt'],
      save: ['*'],
    });
    expect(request.metadata).toEqual({
      filepath: 'p.txt, added.txt, del.txt, mv.txt, moved.txt',
      diff: mixed.map((file) => `${file.patch}\n`).join(''),
      files: mixed,
    });
    for (const [index, dir, n] of [
      [1, 'one', 1],
      [2, 'five', 5],
      [3, 'fifty', 50],
    ] as const) {
      const asked = found[index]!.request;
      expect(asked.resources).toEqual(names(dir, n));
      expect(asked.save).toEqual(['*']);
      expect(asked.metadata.filepath).toBe(names(dir, n).join(', '));
      expect(asked.metadata.files).toEqual(
        names(dir, n).map((name) => entry(name, 'modified', '@@ -1,1 +1,1 @@\n-n\n+N\n')),
      );
    }
    for (const call of found.filter((each) => each.request)) {
      expect((await reply(instance, call.request, { decision: 'once' })).status).toBe(204);
    }
    expect((await executionEnd(stream, session.id, { from, ms: 30_000 })).type).toBe(
      'session.execution.succeeded',
    );
    const after = callsOf(stream, session.id, from);
    for (const index of [0, 1, 2, 3]) {
      expect(after[index]!.success.metadata).toEqual({
        files: found[index]!.request.metadata.files,
        truncated: false,
      });
    }
    // A formatter's change shows as a difference between the request and the result.
    expect(changed(found[4]!.request.metadata.files[0].patch)).toEqual(['-z', '+y']);
    expect(changed(after[4]!.success.metadata.files[0].patch)).toEqual(['-z', '+Y']);
    expect(text(abs('p.txt'))).toBe('one\nTWO\nthree\n');
    expect(text(abs('fifty/f50.txt'))).toBe('N\n');

    // P2 for `patch`: a reject with a message.
    const rejected = await step(instance, stream, mock, session.id, 'PATCHREJECT', [
      patch('*** Update File: p.txt', '@@', '-one', '+ONE'),
    ]);
    const [held] = rejected.calls;
    expect(
      (await reply(instance, held!.request, { decision: 'reject', message: 'Not in p.txt.' }))
        .status,
    ).toBe(204);
    expect((await executionEnd(stream, session.id, { from: rejected.from })).type).toBe(
      'session.execution.succeeded',
    );
    expect(callsOf(stream, session.id, rejected.from)[0]?.failed?.error).toEqual({
      type: 'permission.rejected',
      message: 'Not in p.txt.',
    });
    expect(text(abs('p.txt'))).toBe('one\nTWO\nthree\n');
    const next = mock.turns().find(both(fromUser('PATCHREJECT'), afterTool));
    expect(toolResults(next).at(-1)).toContain('Not in p.txt.');
  }, 120_000);

  // The base of the relative paths of an edit request for a session in a subfolder of a Git
  // repository (#367, finding 11 of review 1 of #358): the session's folder, at depth 1 and 3, and
  // whatever the instance's own folder is; a file above the folder is `../x` inside the repository
  // and absolute outside it. The data-loss guard, Open diff and the card resolve against it.
  describe.each([['work'], ['home']])(
    'P1 (SPEC-CHG-09, #367): a session in a subfolder of a Git repository (instance started in %s)',
    (instanceFolder) => {
      it('`resources`, `metadata.files[].file` and the paths the call writes are relative to the session folder, not to the repository root or the instance; a file above the folder is `../x` in the repository, absolute outside it; the patch headers are absolute', async () => {
        const { mock, sandbox } = await prepare();
        addPatchModel(sandbox);
        const instance = await startOpencode({
          binary,
          sandbox,
          cwd: instanceFolder === 'work' ? sandbox.work : sandbox.home,
        });
        const stream = await instance.events();
        const filesOf = (request: unknown) =>
          (request as { metadata: { files: { file: string; patch: string }[] } }).metadata.files;
        const resourcesOf = (request: unknown) => (request as { resources: string[] }).resources;
        git(sandbox.work, 'init', '-q', '-b', 'main');
        // Names with spaces and non-ASCII characters, and a relative path of 260 characters.
        const spaced = 'dir with space/Äö ü ß 日本.txt';
        const long = `${'d'.repeat(100)}/${'e'.repeat(100)}/${'f'.repeat(54)}.txt`;
        expect(long).toHaveLength(260);
        const places = [
          { name: 'depth 1', dir: join(sandbox.work, 'pkg'), inRepo: true },
          { name: 'depth 3', dir: join(sandbox.work, 'a', 'b', 'pkg'), inRepo: true },
          { name: 'outside a repository', dir: join(sandbox.root, 'plain'), inRepo: false },
        ];
        // The same names in the repository root and in the session folder, with other texts: the
        // file a call changes says which base it used. A file above the folder has one text.
        const NAMES = ['f.txt', 'g.txt', 'pf.txt', 'pd.txt', 'pm.txt', spaced, long];
        for (const { dir, inRepo } of places) {
          for (const base of new Set([dir, inRepo ? sandbox.work : dir])) {
            for (const name of NAMES) {
              mkdirSync(join(base, name, '..'), { recursive: true });
              writeFileSync(join(base, name), `same\n${base === dir ? 'sub' : 'root'}\n`);
            }
          }
          for (const name of ['up.txt', 'up2.txt', 'pu.txt']) {
            writeFileSync(join(dir, '..', name), 'same\nup\n');
          }
        }
        git(sandbox.work, 'add', '-A');
        git(sandbox.work, 'commit', '-qm', 'init');

        for (const { name: place, dir, inRepo } of places) {
          const at = (...names: string[]) => join(dir, ...names);
          // The root of the repository, or the folder itself where there is none.
          const root = inRepo ? sandbox.work : dir;
          /** The path OpenCode names `file` (absolute) by. */
          const named = (file: string) => {
            const path = relative(dir, file);
            return inRepo || !path.startsWith('..') ? path : file;
          };
          const s1 = await createSession(instance, dir, { permissions: ASK_EDITS });
          const above = (name: string) => resolve(dir, '..', name);
          const turn = await step(instance, stream, mock, s1.id, 'SUBFOLDER', [
            edit('f.txt', 'same', 'SAME'),
            edit('../up.txt', 'same', 'SAME'),
            edit(above('up2.txt'), 'same', 'SAME'),
            edit(spaced, 'same', 'SAME'),
            edit(long, 'same', 'SAME'),
            write(at('abs.txt'), 'abs\n'),
            write('w.txt', 'new\n'),
            write('g.txt', 'over\n'),
          ]);
          expect(turn.calls.map(decision), place).toEqual(turn.calls.map(() => 'ask'));
          const expected = [
            'f.txt',
            named(above('up.txt')),
            named(above('up2.txt')),
            spaced,
            long,
            'abs.txt',
            'w.txt',
            'g.txt',
          ];
          // Whatever the call named: the request names the file relative to the session's folder.
          expect(
            turn.calls.map((call) => call.request.resources),
            place,
          ).toEqual(expected.map((path) => [path]));
          turn.calls.forEach((call, index) => {
            const [file] = filesOf(call.request);
            expect(file!.file, place).toBe(expected[index]);
            // The jsdiff headers of an edit or write request name the same relative path.
            expect(file!.patch.split('\n').slice(0, 4), place).toEqual([
              `Index: ${expected[index]!}`,
              '='.repeat(67),
              `--- ${expected[index]!}`,
              `+++ ${expected[index]!}`,
            ]);
          });
          expect(expected[1], place).toBe(inRepo ? '../up.txt' : above('up.txt'));
          for (const call of turn.calls) {
            expect((await reply(instance, call.request, { decision: 'once' })).status).toBe(204);
          }
          expect((await executionEnd(stream, s1.id, { from: turn.from })).type, place).toBe(
            'session.execution.succeeded',
          );
          // What the call wrote is `<session folder>/<the path of the request>`, never the file
          // of the same name in the repository root.
          for (const path of ['f.txt', spaced, long]) {
            expect(text(at(path)), `${place} ${path}`).toBe('SAME\nsub\n');
            if (inRepo)
              expect(text(join(root, path)), `${place} root ${path}`).toBe('same\nroot\n');
          }
          expect(text(resolve(dir, expected[1]!)), place).toBe('SAME\nup\n');
          expect(text(resolve(dir, expected[2]!)), place).toBe('SAME\nup\n');
          expect(text(at('abs.txt')), place).toBe('abs\n');
          expect(text(at('w.txt')), place).toBe('new\n');
          expect(text(at('g.txt')), place).toBe('over\n');
          if (inRepo) {
            for (const name of ['w.txt', 'abs.txt'])
              expect(text(join(root, name)), place).toBeNull();
            expect(text(join(root, 'g.txt')), place).toBe('same\nroot\n');
          }

          // `patch`: the same base, headers with absolute paths; a move names both paths.
          const s2 = await createSession(instance, dir, { permissions: ASK_EDITS, ...patchModel });
          const many = Array.from({ length: 50 }, (_, i) => `many/f${String(i + 1)}.txt`);
          for (const name of many) {
            mkdirSync(at(name, '..'), { recursive: true });
            writeFileSync(at(name), 'n\n');
          }
          const update = (file: string) => [`*** Update File: ${file}`, '@@', '-same', '+SAME'];
          const turn2 = await step(instance, stream, mock, s2.id, 'SUBPATCH', [
            patch(
              ...update('pf.txt'),
              ...update('../pu.txt'),
              '*** Add File: added.txt',
              '+added',
              '*** Delete File: pd.txt',
              '*** Update File: pm.txt',
              '*** Move to: moved.txt',
              '@@',
              '-same',
              '+moved',
            ),
            patch(...many.flatMap((file) => [`*** Update File: ${file}`, '@@', '-n', '+N'])),
            patch(),
          ]);
          expect(turn2.calls.map(decision), place).toEqual([
            'ask',
            'ask',
            'failed: patch rejected: empty patch',
          ]);
          const [mixed, fifty] = turn2.calls.map((call) => call.request);
          const files = ['pf.txt', named(above('pu.txt')), 'added.txt', 'pd.txt', 'moved.txt'];
          expect(resourcesOf(mixed), place).toEqual([
            'pf.txt',
            files[1],
            'added.txt',
            'pd.txt',
            'pm.txt',
            'moved.txt',
          ]);
          expect((mixed as { metadata: { filepath: string } }).metadata.filepath, place).toBe(
            resourcesOf(mixed).join(', '),
          );
          expect(
            filesOf(mixed).map((file) => file.file),
            place,
          ).toEqual(files);
          // The headers are absolute: under the folder, the file above it by its real path, a move
          // headed by the old path.
          expect(
            filesOf(mixed).map((file) => file.patch.split('\n')[2]),
            place,
          ).toEqual(
            [at('pf.txt'), above('pu.txt'), at('added.txt'), at('pd.txt'), at('pm.txt')].map(
              (path) => `--- ${path}`,
            ),
          );
          expect(resourcesOf(fifty), place).toEqual(many);
          expect(
            filesOf(fifty).map((file) => file.file),
            place,
          ).toEqual(many);
          expect(
            filesOf(fifty).every((file, index) =>
              file.patch.startsWith(`Index: ${at(many[index]!)}\n`),
            ),
            place,
          ).toBe(true);
          for (const request of [mixed, fifty]) {
            expect((await reply(instance, request, { decision: 'once' })).status).toBe(204);
          }
          expect((await executionEnd(stream, s2.id, { from: turn2.from })).type, place).toBe(
            'session.execution.succeeded',
          );
          expect(text(at('pf.txt')), place).toBe('SAME\nsub\n');
          expect(text(above('pu.txt')), place).toBe('SAME\nup\n');
          expect(text(at('added.txt')), place).toBe('added\n');
          expect(text(at('pd.txt')), place).toBeNull();
          expect(text(at('pm.txt')), place).toBeNull();
          expect(text(at('moved.txt')), place).toBe('moved\nsub\n');
          expect(text(at('many', 'f50.txt')), place).toBe('N\n');
          if (inRepo) {
            // The repository root's namesakes are untouched.
            for (const name of ['pf.txt', 'pd.txt', 'pm.txt']) {
              expect(text(join(root, name)), `${place} root ${name}`).toBe('same\nroot\n');
            }
            for (const name of ['added.txt', 'moved.txt']) {
              expect(text(join(root, name)), `${place} root ${name}`).toBeNull();
            }
          }
        }
      }, 180_000);
    },
  );
  // ---------------------------------------------------------------------------------------------
  // P2: replies
  // ---------------------------------------------------------------------------------------------

  it('P2 (SPEC-CHG-09 AC-3, SPEC-PERM-08): a reject of an edit and a write request with a message of 1, 10,000 or 262,144 characters writes nothing, fails both calls `permission.rejected` with it, and the next model request has it whole in each tool result; without a message the call is declined and the turn ends `interrupted`', async () => {
    const { mock, sandbox, instance, stream } = await start();
    files(sandbox, { 'a.txt': 'alpha\n' });
    const session = await createSession(instance, sandbox.work, { permissions: ASK_EDITS });
    for (const [marker, message] of [
      ['ONECHAR', 'Ω'],
      ['TENK', `Use a map instead. ${'k'.repeat(10_000 - 19)}`],
      ['HUGE', 'h'.repeat(262_144)],
    ] as const) {
      const { from, calls: found } = await step(instance, stream, mock, session.id, marker, [
        edit('a.txt', 'alpha', 'beta'),
        write('w.txt', 'w\n'),
      ]);
      expect(found.map(decision)).toEqual(['ask', 'ask']);
      expect(
        (await reply(instance, found[0]!.request, { decision: 'reject', message })).status,
      ).toBe(204);
      expect((await executionEnd(stream, session.id, { from })).type).toBe(
        'session.execution.succeeded',
      );
      for (const call of callsOf(stream, session.id, from)) {
        expect(call.failed?.error).toEqual({ type: 'permission.rejected', message });
      }
      expect(text(join(sandbox.work, 'a.txt'))).toBe('alpha\n');
      expect(existsSync(join(sandbox.work, 'w.txt'))).toBe(false);
      const next = mock.turns().find(both(fromUser(marker), afterTool));
      const results = toolResults(next).slice(-2);
      expect(results).toHaveLength(2);
      for (const each of results) expect(each).toContain(message);
    }

    const { from, calls: found } = await step(instance, stream, mock, session.id, 'NOMSG', [
      edit('a.txt', 'alpha', 'beta'),
    ]);
    expect((await reply(instance, found[0]!.request, { decision: 'reject' })).status).toBe(204);
    // The reason is `shutdown` up to 2.4.4, `user` (as for a Stop) from 2.4.5 on (#427).
    expect(await executionEnd(stream, session.id, { from })).toMatchObject({
      type: 'session.execution.interrupted',
      data: { reason: atLeast(version, '2.4.5') ? 'user' : 'shutdown' },
    });
    expect(callsOf(stream, session.id, from)[0]?.failed?.error).toEqual({
      type: 'aborted',
      message: 'The user declined this tool call',
    });
    expect(text(join(sandbox.work, 'a.txt'))).toBe('alpha\n');
    expect(mock.turns().some(both(fromUser('NOMSG'), afterTool))).toBe(false);
  }, 120_000);

  it('P2 (SPEC-PERM-08, FR-PERM-11): one reject in a step of 5 held edits and a shell request rejects all 6 with its message, the answered one first; nothing runs', async () => {
    const { mock, sandbox, instance, stream } = await start();
    files(sandbox, Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`e${String(n)}.txt`, 'e\n'])));
    const session = await createSession(instance, sandbox.work, {
      permissions: [...ASK_EDITS, rule('shell', '*', 'ask')],
    });
    const { from, calls: found } = await step(instance, stream, mock, session.id, 'CASCADE', [
      ...[1, 2, 3, 4, 5].map((n) => edit(`e${String(n)}.txt`, 'e', 'E')),
      shell('echo hi > shell.txt'),
    ]);
    expect(found.map(decision)).toEqual(Array(6).fill('ask'));
    const third = found[2]!.request;
    expect(
      (await reply(instance, third, { decision: 'reject', message: 'Use a map instead.' })).status,
    ).toBe(204);
    expect((await executionEnd(stream, session.id, { from })).type).toBe(
      'session.execution.succeeded',
    );
    const replied = eventsOf(stream, session.id, from)
      .filter((event) => event.type === 'permission.replied')
      .map((event) => event.data);
    expect(replied[0]).toEqual({ sessionID: session.id, requestID: third.id, reply: 'reject' });
    expect(replied.map((entry) => entry.requestID).sort()).toEqual(
      found.map((call) => call.request.id as string).sort(),
    );
    expect(replied.every((entry) => entry.reply === 'reject')).toBe(true);
    for (const call of callsOf(stream, session.id, from)) {
      expect(call.failed?.error).toEqual({
        type: 'permission.rejected',
        message: 'Use a map instead.',
      });
    }
    for (const n of [1, 2, 3, 4, 5]) {
      expect(text(join(sandbox.work, `e${String(n)}.txt`))).toBe('e\n');
    }
    expect(existsSync(join(sandbox.work, 'shell.txt'))).toBe(false);
    expect(await pending(instance)).toEqual([]);
  });

  it("P2 (SPEC-CHG-09, FR-CHG-07): a file the user changes while its edit is held: `once` writes what the request showed, computed from the file as it was when the call asked, over the user's change (also where `oldString` is gone)", async () => {
    const { mock, sandbox, instance, stream } = await start();
    files(sandbox, { 'gone.txt': 'alpha\n', 'kept.txt': 'alpha\n' });
    const session = await createSession(instance, sandbox.work, { permissions: ASK_EDITS });
    const { from, calls: found } = await step(instance, stream, mock, session.id, 'MOVED', [
      edit('gone.txt', 'alpha', 'beta'),
      edit('kept.txt', 'alpha', 'beta'),
    ]);
    expect(found.map(decision)).toEqual(['ask', 'ask']);
    // The user's edits while held: the first removes `oldString`, the second adds a line.
    writeFileSync(join(sandbox.work, 'gone.txt'), 'changed by the user\n');
    writeFileSync(join(sandbox.work, 'kept.txt'), 'alpha\nadded by the user\n');
    for (const call of found) await reply(instance, call.request, { decision: 'once' });
    expect((await executionEnd(stream, session.id, { from })).type).toBe(
      'session.execution.succeeded',
    );
    expect(text(join(sandbox.work, 'gone.txt'))).toBe('beta\n');
    expect(text(join(sandbox.work, 'kept.txt'))).toBe('beta\n');
    const [gone, kept] = callsOf(stream, session.id, from);
    expect(gone!.success.metadata.files).toEqual([oneLine('gone.txt', 'alpha', 'beta')]);
    expect(kept!.success.metadata.files).toEqual([oneLine('kept.txt', 'alpha', 'beta')]);
  });

  // ---------------------------------------------------------------------------------------------
  // P3: rules
  // ---------------------------------------------------------------------------------------------

  describe('P3 (SPEC-PERM-06, FR-PERM-09): rules', () => {
    /** One new session per case: the decision for each call, then the turn is stopped. */
    async function decide(
      world: Awaited<ReturnType<typeof start>>,
      marker: string,
      calls: ToolCall[],
      extra: Record<string, unknown> = {},
    ): Promise<string[]> {
      const { mock, sandbox, instance, stream } = world;
      const session = await createSession(instance, sandbox.work, extra);
      const { from, calls: found } = await step(instance, stream, mock, session.id, marker, calls);
      if (found.some((call) => call.request)) await interrupt(instance, session.id);
      await executionEnd(stream, session.id, { from });
      return found.map(decision);
    }

    it('session rules come after the agent rules and those after the config rules, last match wins across the three: a session `edit * ask` asks for every edit tool, also where the config or the agent denies or allows; a session `deny` of every resource takes the tool away; an action matches as a wildcard, case-sensitively; rules for `write` and `patch` do not apply', async () => {
      const world = await start({
        permissions: [rule('edit', 'cfg/*', 'deny'), rule('edit', 'agt/*', 'deny')],
        agents: { build: { permissions: [rule('edit', 'agt/*', 'allow')] } },
      });
      const base = { 'cfg/a.txt': 'v\n', 'agt/a.txt': 'v\n', 'free.txt': 'v\n' };
      const run = (marker: string, calls: ToolCall[], extra: Record<string, unknown> = {}) => {
        files(world.sandbox, base);
        return decide(world, marker, calls, extra);
      };
      const three = [
        edit('cfg/a.txt', 'v', 'w'),
        edit('agt/a.txt', 'v', 'w'),
        edit('free.txt', 'v', 'w'),
      ];
      // The agent's own rule (from `agents.build`) comes after the config's.
      expect(await run('NONE', three)).toEqual(['deny', 'allow', 'allow']);
      expect(await run('ASK', three, { permissions: ASK_EDITS })).toEqual(['ask', 'ask', 'ask']);
      // A session `allow` beats a config `deny`.
      expect(await run('ALLOW', three, { permissions: [rule('edit', '*', 'allow')] })).toEqual([
        'allow',
        'allow',
        'allow',
      ]);
      // A deny re-appended after the session `ask` stays a deny.
      expect(
        await run('ASKDENY', three, { permissions: [...ASK_EDITS, rule('edit', 'cfg/*', 'deny')] }),
      ).toEqual(['deny', 'ask', 'ask']);
      expect(
        await run('DENYALL', [edit('free.txt', 'v', 'w')], {
          permissions: [rule('edit', '*', 'deny')],
        }),
      ).toEqual([NO_EDIT_TOOL]);
      // Every edit tool asks as `edit`.
      expect(await run('WRITE', [write('free.txt', 'w\n')], { permissions: ASK_EDITS })).toEqual([
        'ask',
      ]);
      expect(
        await run('PATCHTOOL', [patch('*** Update File: free.txt', '@@', '-v', '+w')], {
          permissions: ASK_EDITS,
          ...patchModel,
        }),
      ).toEqual(['ask']);
      // Actions match as wildcards, case-sensitively.
      expect(
        await run('STAR', [edit('free.txt', 'v', 'w'), read('free.txt')], {
          permissions: [rule('*', '*', 'ask')],
        }),
      ).toEqual(['ask', 'ask']);
      expect(
        await run('ESTAR', [edit('free.txt', 'v', 'w'), read('free.txt')], {
          permissions: [rule('e*', '*', 'ask')],
        }),
      ).toEqual(['ask', 'allow']);
      expect(
        await run('UPPER', [edit('free.txt', 'v', 'w')], { permissions: [rule('E*', '*', 'ask')] }),
      ).toEqual(['allow']);
      // Rules for the actions `write` and `patch` match no tool.
      expect(
        await run('WRITERULE', [write('free.txt', 'w\n'), edit('agt/a.txt', 'v', 'w')], {
          permissions: [rule('write', '*', 'deny'), rule('patch', '*', 'deny')],
        }),
      ).toEqual(['allow', 'allow']);
      expect(
        await run('PATCHRULE', [patch('*** Update File: free.txt', '@@', '-v', '+w')], {
          permissions: [rule('patch', '*', 'deny')],
          ...patchModel,
        }),
      ).toEqual(['allow']);
    }, 120_000);

    it('`GET /api/agent` lists the agents with their own rules once the catalog has loaded, `GET /api/config` the config documents with theirs; a `plan` session denies edits outside its folder, a session `edit * ask` turns that into a request', async () => {
      const world = await start({
        permissions: [rule('edit', 'cfg/*', 'deny')],
        agents: {
          build: { permissions: [rule('edit', 'agt/*', 'allow')] },
          reviewer: {
            mode: 'subagent',
            description: 'Reviews',
            permissions: [rule('edit', '*', 'deny')],
          },
        },
      });
      const { instance, sandbox, stream } = world;
      files(sandbox, { 'free.txt': 'v\n' });
      // The catalog loads in the background once asked for; `agent.updated` announces it. An
      // answer before that may lack the config's agents and rules.
      const listed = await eventually('the config agent is listed', async () => {
        const got = (await instance.api('GET', '/api/agent')).body.data as any[];
        return got.some((agent) => agent.id === 'reviewer') ? got : undefined;
      });
      await stream.waitFor('agent.updated', (e) => e.type === 'agent.updated');
      const at = await instance.api(
        'GET',
        `/api/agent?location[directory]=${encodeURIComponent(sandbox.work)}`,
      );
      const pick = (list: any[]) =>
        Object.fromEntries(
          list
            .filter((agent) => ['build', 'plan', 'reviewer', 'general'].includes(agent.id))
            .map((agent) => [
              agent.id,
              (agent.permissions as any[]).filter(
                (entry) => entry.action === 'edit' || entry.action === '*',
              ),
            ]),
        );
      // Each entry: its built-in rules, the config's top-level rules, then its own from `agents`.
      const planFolder = join(sandbox.home, '.opencode', 'plan');
      const expected = {
        build: [
          rule('*', '*', 'allow'),
          rule('edit', 'cfg/*', 'deny'),
          rule('edit', 'agt/*', 'allow'),
        ],
        general: [rule('*', '*', 'allow'), rule('edit', 'cfg/*', 'deny')],
        plan: [
          rule('*', '*', 'allow'),
          rule('edit', '*', 'deny'),
          rule('edit', join(planFolder, '*'), 'allow'),
          rule('edit', 'cfg/*', 'deny'),
        ],
        reviewer: [
          rule('*', '*', 'allow'),
          rule('edit', 'cfg/*', 'deny'),
          rule('edit', '*', 'deny'),
        ],
      };
      expect(pick(listed)).toEqual(expected);
      expect(pick(at.body.data as any[])).toEqual(expected);
      const config = await instance.api('GET', '/api/config');
      expect(config.status).toBe(200);
      const documents = config.body as any[];
      expect(documents.map((entry) => entry.type)).toEqual(['document', 'directory']);
      expect(documents[0]).toMatchObject({
        type: 'document',
        path: join(sandbox.config, 'opencode', 'opencode.json'),
        info: {
          permissions: [rule('edit', 'cfg/*', 'deny')],
          agents: {
            build: { permissions: [rule('edit', 'agt/*', 'allow')] },
            reviewer: { permissions: [rule('edit', '*', 'deny')] },
          },
        },
      });
      expect(await decide(world, 'PLAN', [edit('free.txt', 'v', 'w')], { agent: 'plan' })).toEqual([
        `failed: Cannot use edit to modify files outside the Plan directory: ${planFolder}`,
      ]);
      expect(
        await decide(world, 'PLANASK', [edit('free.txt', 'v', 'w')], {
          agent: 'plan',
          permissions: ASK_EDITS,
        }),
      ).toEqual(['ask']);
    }, 120_000);

    it('`PATCH /api/session/{sessionID}` `{permissions}` replaces the whole list with 0, 1, 30 or 1,000 rules and a 4,000-character pattern; `session.permissions` and `GET` carry it; the next call uses it', async () => {
      const { mock, sandbox, instance, stream } = await start();
      files(sandbox, { 'a.txt': 'alpha\n' });
      const session = await createSession(instance, sandbox.work);
      const id = session.id as string;
      const fresh = await record(instance, id);
      const set = async (body: Record<string, unknown>) => {
        const from = stream.mark();
        const patched = await instance.api('PATCH', `/api/session/${id}`, body);
        // The event of this list (a PATCH that changes nothing may send none).
        const event = Array.isArray(body.permissions)
          ? (
              await stream.waitFor(
                'session.permissions',
                (e) =>
                  e.type === 'session.permissions' &&
                  e.data.sessionID === id &&
                  JSON.stringify(e.data.permissions) === JSON.stringify(body.permissions),
                { from },
              )
            ).data
          : undefined;
        return { status: patched.status, event, got: (await record(instance, id)).permissions };
      };
      const decideNow = async (marker: string) => {
        const turn = await step(instance, stream, mock, id, marker, [edit('a.txt', 'alpha', 'b')]);
        if (turn.calls.some((call) => call.request)) await interrupt(instance, id);
        await executionEnd(stream, id, { from: turn.from });
        return turn.calls.map(decision);
      };
      const filler = (n: number) =>
        Array.from({ length: n }, (_, i) => rule('shell', `cmd${String(i)} *`, 'deny'));
      const same = (permissions: unknown[]) => ({
        status: 204,
        event: { sessionID: id, permissions },
        got: permissions,
      });

      expect(await set({ permissions: ASK_EDITS })).toEqual(same(ASK_EDITS));
      expect(await decideNow('ONE')).toEqual(['ask']);
      // 30 rules replace the one; the last allows.
      const thirty = [...filler(29), rule('edit', '*', 'allow')];
      expect(await set({ permissions: thirty })).toEqual(same(thirty));
      // 1,000 rules, the last asks.
      const thousand = [...filler(999), rule('edit', '*', 'ask')];
      expect(await set({ permissions: thousand })).toEqual(same(thousand));
      expect(await decideNow('THOUSAND')).toEqual(['ask']);
      // A pattern of 4,000 characters is kept whole (it matches nothing here).
      const long = [...ASK_EDITS, rule('edit', 'a'.repeat(4000), 'allow')];
      expect(await set({ permissions: long })).toEqual(same(long));
      expect(await decideNow('LONG')).toEqual(['ask']);
      // A PATCH without `permissions` keeps them; `null` and `[]`:
      const mark = stream.mark();
      const titled = await set({ title: 'Renamed' });
      const nulled = await set({ permissions: null });
      const restored = await set({ permissions: ASK_EDITS });
      const emptied = await set({ permissions: [] });
      const events = eventsOf(stream, id, mark)
        .filter((e) => e.type === 'session.permissions')
        .map((e) => e.data.permissions);
      const emptyDecision = await decideNow('EMPTY');
      expect(fresh).not.toHaveProperty('permissions');
      expect(titled).toEqual({ status: 204, event: undefined, got: long });
      expect(nulled).toEqual({ status: 204, event: undefined, got: long });
      expect(restored).toEqual(same(ASK_EDITS));
      expect(emptied).toEqual(same([]));
      // Neither the title nor `null` sent `session.permissions`.
      expect(events).toEqual([ASK_EDITS, []]);
      expect(emptyDecision).toEqual(['allow']);
      expect(
        await instance.api('PATCH', `/api/session/${id}`, {
          permissions: [{ action: 'edit', resource: '*', effect: 'maybe' }],
        }),
      ).toMatchObject({ status: 400, body: { _tag: 'InvalidRequestError' } });

      // P7: two PATCHes at once: one wins whole, the one of the last event.
      for (let round = 0; round < 10; round += 1) {
        const a = [...filler(29), rule('edit', `a${String(round)}`, 'ask')];
        const b = [...filler(29), rule('edit', `b${String(round)}`, 'ask')];
        const from = stream.mark();
        const [ra, rb] = await Promise.all([
          instance.api('PATCH', `/api/session/${id}`, { permissions: a }),
          instance.api('PATCH', `/api/session/${id}`, { permissions: b }),
        ]);
        expect([ra.status, rb.status]).toEqual([204, 204]);
        const events = await eventually('both session.permissions events', () => {
          const found = eventsOf(stream, id, from).filter((e) => e.type === 'session.permissions');
          return found.length >= 2 ? found : undefined;
        });
        const got = (await record(instance, id)).permissions;
        expect([a, b]).toContainEqual(got);
        expect(events.at(-1)?.data.permissions).toEqual(got);
      }
    }, 120_000);

    it('a saved `edit *` approval bypasses a session `edit * ask`, a saved `edit src/*` for its files only; a session `deny` stays a deny', async () => {
      const { mock, sandbox, instance, stream } = await start();
      files(sandbox, { 'a.txt': 'v\n', 'b.txt': 'v\n', 'src/s.txt': 'v\n', 'c.txt': 'v\n' });
      const first = await createSession(instance, sandbox.work, { permissions: ASK_EDITS });
      const turn = await step(instance, stream, mock, first.id, 'SAVE', [edit('a.txt', 'v', 'w')]);
      expect((await reply(instance, turn.calls[0]!.request, { decision: 'always' })).status).toBe(
        204,
      );
      await executionEnd(stream, first.id, { from: turn.from });
      const saved = (await instance.api('GET', '/api/permission/saved')).body.data as any[];
      expect(saved.map(({ action, resource }) => ({ action, resource }))).toEqual([
        { action: 'edit', resource: '*' },
      ]);
      // `always` adds no session rule.
      expect((await record(instance, first.id)).permissions).toEqual(ASK_EDITS);
      const run = async (marker: string, calls: ToolCall[], permissions: unknown[]) => {
        const session = await createSession(instance, sandbox.work, { permissions });
        const result = await step(instance, stream, mock, session.id, marker, calls);
        if (result.calls.some((call) => call.request)) await interrupt(instance, session.id);
        await executionEnd(stream, session.id, { from: result.from });
        return result.calls.map(decision);
      };
      expect(await run('BYPASS', [edit('b.txt', 'v', 'w')], ASK_EDITS)).toEqual(['allow']);
      expect(
        await run('DENY', [edit('c.txt', 'v', 'w')], [...ASK_EDITS, rule('edit', 'c.txt', 'deny')]),
      ).toEqual(['deny']);
      const updated = await instance.api(
        'PATCH',
        `/api/permission/saved/${saved[0].id as string}`,
        { resource: 'src/*' },
      );
      expect(updated.status).toBe(200);
      expect(updated.body.data).toMatchObject({ action: 'edit', resource: 'src/*' });
      expect(
        await run('NARROW', [edit('src/s.txt', 'v', 'w'), edit('c.txt', 'v', 'w')], ASK_EDITS),
      ).toEqual(['allow', 'ask']);
    }, 120_000);

    it('a change of the user config sends `config.updated` (with the location), then `agent.updated`, after which `GET /api/agent` has the new rules; the next session asks by them', async () => {
      const { mock, sandbox, instance, stream } = await start();
      files(sandbox, { 'a.txt': 'v\n' });
      const file = join(sandbox.config, 'opencode', 'opencode.json');
      const config = JSON.parse(readFileSync(file, 'utf8'));
      /** The edit rules of the `build` agent, as `GET /api/agent` lists them. */
      const buildRules = async () => {
        const agents = (await instance.api('GET', '/api/agent')).body.data as any[];
        return (agents.find((agent) => agent.id === 'build')?.permissions as any[]).filter(
          (entry) => entry.action === 'edit' || entry.action === '*',
        );
      };
      await eventually('agents are listed', async () =>
        ((await instance.api('GET', '/api/agent')).body.data as unknown[]).length > 0
          ? true
          : undefined,
      );
      // The catalog announces its load (`agent.updated` among others, no `config.updated`) about
      // 100 ms after `GET /api/agent` first lists the agents (2.4.1–2.4.3, #388). The mark goes
      // after that `agent.updated` has reached the stream, or the load's events count as the
      // change's.
      await stream.waitFor('the catalog has loaded', (e) => e.type === 'agent.updated');
      expect(await buildRules()).toEqual([rule('*', '*', 'allow')]);
      const from = stream.mark();
      writeFileSync(file, JSON.stringify({ ...config, permissions: ASK_EDITS }, null, 2));
      const updated = await stream.waitFor('config.updated', (e) => e.type === 'config.updated', {
        from,
      });
      expect(updated).toMatchObject({ data: {}, location: { directory: sandbox.work } });
      const documents = (await instance.api('GET', '/api/config')).body as any[];
      expect(documents[0]).toMatchObject({
        type: 'document',
        path: file,
        info: { permissions: ASK_EDITS },
      });
      // The agents' rules come from the config: OpenCode reloads them after it (about 100 ms
      // later, after `provider.updated` and `model.updated`), and their `agent.updated` follows
      // `config.updated`. The extension reads the agents' rules again on it (SPEC-PERM-06), so
      // `GET /api/agent` must have the new rules by then.
      const agents = await stream.waitFor(
        'agent.updated after config.updated',
        (e) => e.type === 'agent.updated',
        { from: stream.events.indexOf(updated) + 1 },
      );
      expect(agents).toMatchObject({ data: {}, location: { directory: sandbox.work } });
      expect(await buildRules()).toEqual([rule('*', '*', 'allow'), ...ASK_EDITS]);
      const session = await createSession(instance, sandbox.work);
      const turn = await step(instance, stream, mock, session.id, 'AFTER', [
        edit('a.txt', 'v', 'w'),
      ]);
      expect(turn.calls.map(decision)).toEqual(['ask']);
      await interrupt(instance, session.id);
      await executionEnd(stream, session.id, { from: turn.from });
    });
  });

  // ---------------------------------------------------------------------------------------------
  // P4: children
  // ---------------------------------------------------------------------------------------------

  describe('P4 (SPEC-PERM-06, SPEC-SUB-03): children', () => {
    it('a child and a grandchild of a root with `edit * ask` copy it and ask for their first edit; a subagent whose agent denies edits is offered the edit tool and asks too (the copied rule comes last)', async () => {
      const { mock, sandbox, instance, stream } = await start({
        experimental: { subagent_depth: 2 },
        permissions: [rule('subagent', '*', 'allow'), rule('question', '*', 'allow')],
        agents: {
          reviewer: {
            mode: 'subagent',
            description: 'Reviews',
            permissions: [rule('edit', '*', 'deny')],
          },
        },
      });
      files(sandbox, { 'c.txt': 'v\n', 'g.txt': 'v\n', 'r.txt': 'v\n' });
      const root = (await createSession(instance, sandbox.work, { permissions: ASK_EDITS }))
        .id as string;
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser('PARENT'), notAfterTool),
          calls: [subagentCall('LVL1X'), subagentCall('REVIEW', { agent: 'reviewer' })],
        },
        { kind: 'text', when: both(fromUser('PARENT'), afterTool), text: 'Started.' },
        {
          kind: 'tools',
          when: both(fromUser('LVL1X'), notAfterTool),
          calls: [edit('c.txt', 'v', 'w'), subagentCall('LVL2X')],
        },
        {
          kind: 'tools',
          when: both(fromUser('LVL2X'), notAfterTool),
          calls: [edit('g.txt', 'v', 'w')],
        },
        {
          kind: 'tools',
          when: both(fromUser('REVIEW'), notAfterTool),
          calls: [edit('r.txt', 'v', 'w')],
        },
      );
      await prompt(instance, root, { text: 'PARENT' });
      const requests = await eventually('three edit requests of the children', () => {
        const found = stream.events.filter(
          (e) => e.type === 'permission.asked' && e.data.action === 'edit',
        );
        return found.length >= 3 ? found.map((e) => e.data) : undefined;
      });
      const children = stream.events.filter(
        (e) => e.type === 'session.created' && e.data.sessionID !== root,
      );
      expect(children).toHaveLength(3);
      const seen: string[] = [];
      for (const created of children) {
        const info = await record(instance, created.data.sessionID as string);
        expect(info.permissions).toEqual(ASK_EDITS);
        const asked = requests.find((request) => request.sessionID === info.id);
        seen.push(`${info.agent as string}:${String(asked?.resources[0])}`);
      }
      expect(seen.sort()).toEqual(['general:c.txt', 'general:g.txt', 'reviewer:r.txt']);
      const offered = mock
        .turns()
        .filter(fromUser('REVIEW'))
        .flatMap((turn) => (turn.body.tools ?? []).map((tool) => tool.function.name));
      expect(offered).toContain('edit');
      await interrupt(instance, root);
    }, 120_000);

    it("a `PATCH` of a child's rules between its creation and its first call applies to that call; a `PATCH` while its edit is held leaves the request pending, and the child's next call uses the new rules", async () => {
      const { mock, sandbox, instance, stream } = await start();
      files(sandbox, { 'q.txt': 'v\n', 'h1.txt': 'v\n', 'h2.txt': 'v\n' });
      const root = (await createSession(instance, sandbox.work, { permissions: ASK_EDITS }))
        .id as string;
      const held = gate();
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser('PARENT'), notAfterTool),
          calls: [subagentCall('GATED')],
        },
        { kind: 'text', when: both(fromUser('PARENT'), afterTool), text: 'Started.' },
        { kind: 'text', when: fromUser('background-result'), text: 'Noted.' },
        {
          kind: 'tools',
          when: both(fromUser('GATED'), notAfterTool),
          after: held.promise,
          calls: [edit('q.txt', 'v', 'w')],
        },
        { kind: 'text', when: both(fromUser('GATED'), afterTool), text: 'Child done.' },
      );
      let from = stream.mark();
      await prompt(instance, root, { text: 'PARENT' });
      const child = (
        await stream.waitFor(
          'the child is created',
          (e) => e.type === 'session.created' && e.data.parentID === root,
          { from },
        )
      ).data.sessionID as string;
      let mark = stream.mark();
      expect(
        (
          await instance.api('PATCH', `/api/session/${child}`, {
            permissions: [...ASK_EDITS, rule('edit', 'q.txt', 'deny')],
          })
        ).status,
      ).toBe(204);
      await stream.waitFor(
        "the child's rules",
        (e) => e.type === 'session.permissions' && e.data.sessionID === child,
        { from: mark },
      );
      held.open();
      const [first] = await settled(stream, child, 0, 1);
      expect(decision(first!)).toBe('deny');
      expect(first!.failed.error).toEqual({
        type: 'permission.rejected',
        message: 'Permission denied: edit',
      });
      await executionEnd(stream, child, { from });
      await settle(instance);

      // A second child: its edit held, then a PATCH that allows edits.
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser('SECOND'), notAfterTool),
          calls: [subagentCall('HELD')],
        },
        { kind: 'text', when: both(fromUser('SECOND'), afterTool), text: 'Started.' },
        {
          kind: 'tools',
          when: both(fromUser('HELD'), notAfterTool),
          calls: [edit('h1.txt', 'v', 'w')],
        },
        {
          kind: 'tools',
          when: both(fromUser('HELD'), afterTool),
          calls: [edit('h2.txt', 'v', 'w')],
        },
        { kind: 'text', when: both(fromUser('HELD'), afterTool), text: 'Child done.' },
      );
      from = stream.mark();
      await prompt(instance, root, { text: 'SECOND' });
      const request = (
        await stream.waitFor(
          "the second child's request",
          (e) => e.type === 'permission.asked' && e.data.resources?.[0] === 'h1.txt',
          { from },
        )
      ).data;
      const second = request.sessionID as string;
      mark = stream.mark();
      await instance.api('PATCH', `/api/session/${second}`, {
        permissions: [rule('edit', '*', 'allow')],
      });
      await stream.waitFor(
        "the second child's rules",
        (e) => e.type === 'session.permissions' && e.data.sessionID === second,
        { from: mark },
      );
      expect((await pending(instance)).map((entry) => entry.id)).toEqual([request.id]);
      expect((await reply(instance, request, { decision: 'once' })).status).toBe(204);
      await executionEnd(stream, second, { from });
      expect(callsOf(stream, second, from).map(decision)).toEqual(['ask', 'allow']);
      expect(text(join(sandbox.work, 'h2.txt'))).toBe('w\n');
    }, 120_000);
  });

  // ---------------------------------------------------------------------------------------------
  // P5: agent switch
  // ---------------------------------------------------------------------------------------------

  it('P5 (SPEC-PERM-06): `session.agent.selected` while an edit is held leaves it held and `once` writes it; the next model step is checked against the new agent; a switch during a model request leaves that step with the old agent', async () => {
    const { mock, sandbox, instance, stream } = await start();
    files(sandbox, { 'held.txt': 'v\n', 'other.txt': 'v\n', 'one.txt': 'v\n', 'two.txt': 'v\n' });
    // Plan denies edits; the session rule asks for held.txt only.
    const session = await createSession(instance, sandbox.work, {
      permissions: [rule('edit', 'held.txt', 'ask')],
    });
    const id = session.id as string;
    // Plan mode adds a message of its own after the switch: match on the whole conversation.
    const planNote = containing('You are in Plan mode');
    mock.script(
      {
        kind: 'tools',
        when: (r) => containing('HELDSWITCH')(r) && notAfterTool(r) && !planNote(r),
        calls: [edit('held.txt', 'v', 'w')],
      },
      {
        kind: 'tools',
        when: (r) => containing('HELDSWITCH')(r) && notAfterTool(r) && planNote(r),
        calls: [edit('other.txt', 'v', 'w')],
      },
      { kind: 'text', when: both(containing('HELDSWITCH'), afterTool), text: 'Done.' },
    );
    let from = stream.mark();
    await prompt(instance, id, { text: 'HELDSWITCH' });
    const request = (
      await stream.waitFor('the request', (e) => e.type === 'permission.asked', { from })
    ).data;
    let mark = stream.mark();
    expect((await instance.api('POST', `/api/session/${id}/agent`, { agent: 'plan' })).status).toBe(
      204,
    );
    const selected = await stream.waitFor(
      'session.agent.selected',
      (e) => e.type === 'session.agent.selected' && e.data.sessionID === id,
      { from: mark },
    );
    expect(selected.data).toMatchObject({ sessionID: id, agent: 'plan' });
    expect((await pending(instance)).map((entry) => entry.id)).toEqual([request.id]);
    expect((await reply(instance, request, { decision: 'once' })).status).toBe(204);
    await executionEnd(stream, id, { from });
    // The held call was checked against build and writes; the next step is plan's.
    expect(callsOf(stream, id, from).map(decision)).toEqual([
      'ask',
      `failed: Cannot use edit to modify files outside the Plan directory: ${join(sandbox.home, '.opencode', 'plan')}`,
    ]);
    expect(text(join(sandbox.work, 'held.txt'))).toBe('w\n');
    expect(text(join(sandbox.work, 'other.txt'))).toBe('v\n');

    // A switch while the model request of the second step is out.
    const fresh = (await createSession(instance, sandbox.work)).id as string;
    const between = gate();
    mock.script(
      {
        kind: 'tools',
        when: both(containing('BETWEEN'), notAfterTool),
        calls: [edit('one.txt', 'v', 'w')],
      },
      {
        kind: 'tools',
        when: both(containing('BETWEEN'), afterTool),
        after: between.promise,
        calls: [edit('two.txt', 'v', 'w')],
      },
      { kind: 'text', when: containing('BETWEEN'), text: 'Done.' },
    );
    from = stream.mark();
    await prompt(instance, fresh, { text: 'BETWEEN' });
    await eventually('the second step asks the model', () =>
      mock.turns().filter(both(containing('BETWEEN'), afterTool)).length >= 1 ? true : undefined,
    );
    mark = stream.mark();
    await instance.api('POST', `/api/session/${fresh}/agent`, { agent: 'plan' });
    await stream.waitFor(
      'session.agent.selected',
      (e) => e.type === 'session.agent.selected' && e.data.sessionID === fresh,
      { from: mark },
    );
    between.open();
    await executionEnd(stream, fresh, { from });
    expect(callsOf(stream, fresh, from).map(decision)).toEqual(['allow', 'allow']);
  }, 120_000);

  // ---------------------------------------------------------------------------------------------
  // P6: revert, Stop and delete
  // ---------------------------------------------------------------------------------------------

  describe('P6 (SPEC-PERM-08, SPEC-CHG-07): around a revert, Stop and delete', () => {
    it('Stop (`interrupt`) with 3 held edits withdraws them without `permission.replied`: they leave the list, the calls fail and the turn ends `interrupted`; a reply afterwards is 404', async () => {
      const { mock, sandbox, instance, stream } = await start();
      files(sandbox, { 'a.txt': 'v\n', 'b.txt': 'v\n' });
      const session = await createSession(instance, sandbox.work, { permissions: ASK_EDITS });
      const { from, calls: found } = await step(instance, stream, mock, session.id, 'STOP', [
        edit('a.txt', 'v', 'w'),
        edit('b.txt', 'v', 'w'),
        write('c.txt', 'c\n'),
      ]);
      expect(found.map(decision)).toEqual(['ask', 'ask', 'ask']);
      const mark = stream.mark();
      expect(await interrupt(instance, session.id)).toEqual({
        status: 200,
        body: { interrupted: true },
      });
      expect(await executionEnd(stream, session.id, { from })).toMatchObject({
        type: 'session.execution.interrupted',
        data: { reason: 'user' },
      });
      const after = eventsOf(stream, session.id, mark);
      for (const call of callsOf(stream, session.id, from)) {
        expect(call.failed?.error).toEqual({
          type: 'aborted',
          message: 'Tool execution interrupted',
        });
      }
      expect(after.filter((e) => e.type === 'permission.replied')).toEqual([]);
      expect(await pending(instance)).toEqual([]);
      expect((await reply(instance, found[0]!.request, { decision: 'once' })).status).toBe(404);
      expect(text(join(sandbox.work, 'a.txt'))).toBe('v\n');
      expect(existsSync(join(sandbox.work, 'c.txt'))).toBe(false);
    });

    it('`DELETE` of a session with a held edit: the call fails, the turn ends `interrupted`, the session is deleted, the request leaves the list without `permission.replied`; a reply afterwards is 404 `SessionNotFoundError`', async () => {
      const { mock, sandbox, instance, stream } = await start();
      files(sandbox, { 'a.txt': 'v\n' });
      const session = await createSession(instance, sandbox.work, { permissions: ASK_EDITS });
      const { calls: found } = await step(instance, stream, mock, session.id, 'DELETE', [
        edit('a.txt', 'v', 'w'),
      ]);
      const mark = stream.mark();
      expect((await instance.api('DELETE', `/api/session/${session.id as string}`)).status).toBe(
        204,
      );
      await stream.waitFor(
        'session.deleted',
        (e) => e.type === 'session.deleted' && e.data.sessionID === session.id,
        { from: mark },
      );
      const types = eventsOf(stream, session.id, mark).map((e) => e.type);
      expect(types).toContain('session.tool.failed');
      expect(types).not.toContain('permission.replied');
      expect(types.indexOf('session.execution.interrupted')).toBeLessThan(
        types.indexOf('session.deleted'),
      );
      expect(await pending(instance)).toEqual([]);
      expect(await reply(instance, found[0]!.request, { decision: 'once' })).toMatchObject({
        status: 404,
        body: { _tag: 'SessionNotFoundError', sessionID: session.id },
      });
      expect(text(join(sandbox.work, 'a.txt'))).toBe('v\n');
    });

    it("a child's edit held while its parent's revert is staged stays pending, and `once` writes it; the child's result waits in the parent's inbox", async () => {
      const { mock, sandbox, instance, stream } = await start();
      repo(sandbox.work, { 'c.txt': 'v\n' });
      const root = (
        await createSession(instance, sandbox.work, {
          permissions: [rule('edit', 'c.txt', 'ask')],
        })
      ).id as string;
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser('PARENT'), notAfterTool),
          calls: [write('p.txt', 'p\n'), subagentCall('CHILD')],
        },
        { kind: 'text', when: both(fromUser('PARENT'), afterTool), text: 'Started.' },
        { kind: 'text', when: fromUser('background-result'), text: 'Noted.' },
        {
          kind: 'tools',
          when: both(fromUser('CHILD'), notAfterTool),
          calls: [edit('c.txt', 'v', 'w')],
        },
        { kind: 'text', when: both(fromUser('CHILD'), afterTool), text: 'Child done.' },
      );
      const from = stream.mark();
      const item = await prompt(instance, root, { text: 'PARENT' });
      const request = (
        await stream.waitFor('the child asks', (e) => e.type === 'permission.asked', { from })
      ).data;
      expect(request.sessionID).not.toBe(root);
      await executionEnd(stream, root, { from });
      await eventually('the root is idle', async () =>
        (await instance.api('GET', '/api/session/active')).body.data[root] ? undefined : true,
      );
      const staged = await instance.api('POST', `/api/session/${root}/revert/stage`, {
        messageID: item.id,
        files: true,
      });
      expect(staged.status).toBe(200);
      expect(text(join(sandbox.work, 'p.txt'))).toBeNull();
      expect((await pending(instance)).map((entry) => entry.id)).toEqual([request.id]);
      const mark = stream.mark();
      expect((await reply(instance, request, { decision: 'once' })).status).toBe(204);
      await executionEnd(stream, request.sessionID as string, { from: mark });
      expect(text(join(sandbox.work, 'c.txt'))).toBe('w\n');
      await stream.waitFor(
        "the child's result in the root's inbox",
        (e) => e.type === 'session.inbox.enqueued' && e.data.sessionID === root,
        { from: mark },
      );
      expect(typesOfRoot(stream, root, mark)).not.toContain('session.execution.started');
      expect((await record(instance, root)).revert).toBeDefined();
    }, 120_000);
  });

  // ---------------------------------------------------------------------------------------------
  // P7: two clients
  // ---------------------------------------------------------------------------------------------

  it('P7 (SPEC-PERM-08): a held edit answered by another client of the instance: both streams get `permission.replied`, a second reply is 404; a second instance on the same database lists no request and its reply is 404', async () => {
    const { mock, sandbox, instance, stream } = await start();
    files(sandbox, { 'a.txt': 'v\n' });
    const session = await createSession(instance, sandbox.work, { permissions: ASK_EDITS });
    const { from, calls: found } = await step(instance, stream, mock, session.id, 'CLIENTS', [
      edit('a.txt', 'v', 'w'),
    ]);
    const request = found[0]!.request;
    const other = await startOpencode({ binary, sandbox });
    expect((await other.api('GET', '/api/permission/request')).body.data).toEqual([]);
    expect((await other.api('GET', `/api/session/${session.id as string}`)).status).toBe(200);
    expect(await reply(other, request, { decision: 'once' })).toMatchObject({
      status: 404,
      body: { _tag: 'PermissionNotFoundError', requestID: request.id },
    });
    expect(await pending(instance)).toEqual([request]);
    const second = await instance.events();
    expect((await reply(instance, request, { decision: 'once' })).status).toBe(204);
    for (const each of [stream, second]) {
      await each.waitFor(
        'permission.replied',
        (e) => e.type === 'permission.replied' && e.data.requestID === request.id,
      );
    }
    expect((await reply(instance, request, { decision: 'once' })).status).toBe(404);
    await executionEnd(stream, session.id, { from });
    expect(text(join(sandbox.work, 'a.txt'))).toBe('w\n');
  }, 120_000);
});

const typesOfRoot = (stream: EventStream, id: string, from: number) =>
  eventsOf(stream, id, from).map((event) => event.type);
