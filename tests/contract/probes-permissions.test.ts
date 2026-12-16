// Probes for what v0.3.0 answers (SPEC-PERM-02, -03, -05, -08): the deny cascade, `always` and
// saved approvals, the `save` patterns and OpenCode's wildcard, replies to settled or unknown
// requests, and questions as forms (fields, dismiss, invalid answers). Each pins the behaviour the
// permission broker, the session grants and the form cards build on, and fails when a version
// changes it. The mock LLM can only ask through the `question` tool: form fields that only MCP
// elicitation produces (`number`, `integer`, `boolean`, `external`, `when`) are not probed here.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanUp,
  createSession,
  eventually,
  eventsOf,
  executionEnd,
  type EventStream,
  type Instance,
  type OpenCodeEvent,
  prepare,
  prompt,
  sleep,
  startOpencode,
} from './harness';
import { afterTool, both, fromUser, type MockLlm, notAfterTool, type ToolCall } from './mock-llm';
import { atLeast, TARGETS } from './versions';

afterEach(cleanUp);

const read = (path: string): ToolCall => ({ name: 'read', args: { path } });
const shell = (command: string): ToolCall => ({ name: 'shell', args: { command } });

/** A rule of the `permissions` list (user config or session). */
const rule = (action: string, resource: string, effect: 'allow' | 'ask' | 'deny') => ({
  action,
  resource,
  effect,
});

/**
 * Sends `marker` to a session whose model calls `calls` in one step and answers "Done." after the
 * results; resolves the `permission.asked` data once `asked` requests are pending.
 */
async function ask(
  instance: Instance,
  stream: EventStream,
  mock: MockLlm,
  sessionID: string,
  marker: string,
  calls: ToolCall[],
  asked = calls.length,
): Promise<any[]> {
  mock.script(
    { kind: 'tools', when: both(fromUser(marker), notAfterTool), calls },
    { kind: 'text', when: both(fromUser(marker), afterTool), text: 'Done.' },
  );
  const from = stream.mark();
  await prompt(instance, sessionID, { text: marker });
  return eventually(`${String(asked)} permission requests of ${marker}`, () => {
    const found = eventsOf(stream, sessionID, from).filter(
      (event) => event.type === 'permission.asked',
    );
    return found.length === asked ? found.map((event) => event.data) : undefined;
  });
}

const reply = (instance: Instance, request: any, body: Record<string, unknown>) =>
  instance.api(
    'POST',
    `/api/session/${request.sessionID as string}/permission/${request.id as string}/reply`,
    body,
  );

const replies = (stream: EventStream, sessionID: string, from = 0) =>
  eventsOf(stream, sessionID, from)
    .filter((event) => event.type === 'permission.replied')
    .map((event) => event.data);

/** The `session.tool.failed` event of a request's tool call. */
const failedCall = (stream: EventStream, request: any) =>
  stream.waitFor(
    `the call of ${request.id as string} failed`,
    (event) => event.type === 'session.tool.failed' && event.data.id === request.source.id,
  );

describe.each(TARGETS)('OpenCode $version', ({ binary, version }) => {
  /** An instance whose sandbox has `.env`, `.env.local` and `sub/.env`. */
  async function start(config: Record<string, unknown> = {}) {
    const { mock, sandbox } = await prepare({ config });
    writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
    writeFileSync(join(sandbox.work, '.env.local'), 'TOKEN=local\n');
    mkdirSync(join(sandbox.work, 'sub'));
    writeFileSync(join(sandbox.work, 'sub', '.env'), 'TOKEN=sub\n');
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    return { mock, sandbox, instance, stream };
  }

  it('SPEC-PERM-08: a reject without a message rejects every pending request of the step, declines their calls and ends the execution as interrupted; other sessions keep theirs', async () => {
    const { mock, sandbox, instance, stream } = await start();
    const session = await createSession(instance, sandbox.work);
    const other = await createSession(instance, sandbox.work);
    const [first, second] = await ask(instance, stream, mock, session.id, 'DENY', [
      read('.env'),
      read('.env.local'),
    ]);
    const [elsewhere] = await ask(instance, stream, mock, other.id, 'OTHER', [read('.env')]);
    const from = stream.mark();
    expect((await reply(instance, first, { decision: 'reject' })).status).toBe(204);
    const end = await executionEnd(stream, session.id, { from });
    // Up to 2.4.4 `shutdown`, not `user` as for a Stop; from 2.4.5 on `user`, as for a Stop
    // (#427). The extension does not read the reason.
    expect(end).toMatchObject({
      type: 'session.execution.interrupted',
      data: { sessionID: session.id, reason: atLeast(version, '2.4.5') ? 'user' : 'shutdown' },
    });
    // Up to 2.4.4 both requests are replied `reject`; from 2.4.5 on only the one answered, and the
    // other is withdrawn without `permission.replied` and its call ends as by a Stop (#427). The
    // store withdraws every pending request of a session whose execution ends `interrupted`, so
    // both cards go; it shows the error message as OpenCode sends it.
    const since245 = atLeast(version, '2.4.5');
    expect(replies(stream, session.id, from)).toEqual([
      { sessionID: session.id, requestID: first.id, reply: 'reject' },
      ...(since245 ? [] : [{ sessionID: session.id, requestID: second.id, reply: 'reject' }]),
    ]);
    for (const request of [first, second]) {
      expect((await failedCall(stream, request)).data.error).toEqual({
        type: 'aborted',
        message:
          since245 && request === second
            ? 'Tool execution interrupted'
            : 'The user declined this tool call',
      });
    }
    expect(mock.turns().some(both(fromUser('DENY'), afterTool))).toBe(false);
    // The request of the other session is still pending; the cascaded one is gone.
    expect((await instance.api('GET', '/api/permission/request')).body.data).toEqual([elsewhere]);
    expect((await reply(instance, second, { decision: 'once' })).status).toBe(404);
  });

  it('SPEC-PERM-08: a reject with a message rejects every pending request of the step with that message, and the turn goes on', async () => {
    const { mock, sandbox, instance, stream } = await start();
    const session = await createSession(instance, sandbox.work);
    const [first, second] = await ask(instance, stream, mock, session.id, 'FEEDBACK', [
      read('.env'),
      read('.env.local'),
    ]);
    const from = stream.mark();
    await reply(instance, first, { decision: 'reject', message: 'Not these files.' });
    expect((await executionEnd(stream, session.id, { from })).type).toBe(
      'session.execution.succeeded',
    );
    expect(replies(stream, session.id, from)).toEqual([
      { sessionID: session.id, requestID: first.id, reply: 'reject' },
      { sessionID: session.id, requestID: second.id, reply: 'reject' },
    ]);
    for (const request of [first, second]) {
      expect((await failedCall(stream, request)).data.error).toEqual({
        type: 'permission.rejected',
        message: 'Not these files.',
      });
    }
    expect(mock.turns().some(both(fromUser('FEEDBACK'), afterTool))).toBe(true);
  });

  it('SPEC-PERM-08: a reply to an answered or unknown request is 404 PermissionNotFoundError', async () => {
    const { mock, sandbox, instance, stream } = await start();
    const session = await createSession(instance, sandbox.work);
    const [request] = await ask(instance, stream, mock, session.id, 'TWICE', [read('.env')]);
    expect((await reply(instance, request, { decision: 'once' })).status).toBe(204);
    const notFound = {
      status: 404,
      body: {
        _tag: 'PermissionNotFoundError',
        requestID: request.id,
        message: `Permission request not found: ${request.id as string}`,
      },
    };
    expect(await reply(instance, request, { decision: 'once' })).toEqual(notFound);
    expect(await reply(instance, request, { decision: 'reject' })).toEqual(notFound);
    const unknown = await reply(instance, { ...request, id: 'per_unknown' }, { decision: 'once' });
    expect(unknown).toMatchObject({
      status: 404,
      body: { _tag: 'PermissionNotFoundError', requestID: 'per_unknown' },
    });
    const invalid = await reply(instance, request, { decision: 'maybe' });
    expect(invalid).toMatchObject({ status: 400, body: { _tag: 'InvalidRequestError' } });
    await executionEnd(stream, session.id);
  });

  it('SPEC-PERM-02: `save` is `*` for read and edit requests and the command prefix plus ` *` per shell command; read resources are relative to the workspace', async () => {
    const { mock, sandbox, instance, stream } = await start({
      permissions: [rule('read', '*', 'ask'), rule('shell', '*', 'ask'), rule('edit', '*', 'ask')],
    });
    writeFileSync(join(sandbox.work, 'a.txt'), 'alpha\n');
    const session = await createSession(instance, sandbox.work);
    const calls = [
      read('.env'),
      read('sub/.env'),
      read(join(sandbox.work, 'a.txt')),
      read('./a.txt'),
      shell('npm test'),
      shell('git status --short'),
      shell('npm run build'),
      shell('echo hi && ls -la'),
      shell('cd sub && ls'),
      shell('FOO=1 npm test'),
      { name: 'edit', args: { path: 'a.txt', oldString: 'alpha', newString: 'beta' } },
      { name: 'write', args: { path: 'out/new.txt', content: 'new\n' } },
    ];
    const requests = await ask(instance, stream, mock, session.id, 'SAVE', calls);
    // Concurrent calls ask in no fixed order: sort by call.
    const byCall = new Map(requests.map((request) => [request.source.id as string, request]));
    const started = eventsOf(stream, session.id)
      .filter((event) => event.type === 'session.tool.input.started')
      .map((event) => event.data.id as string);
    const asked = started.map((id) => {
      const { action, resources, save } = byCall.get(id);
      return { action, resources, save };
    });
    expect(asked).toEqual([
      { action: 'read', resources: ['.env'], save: ['*'] },
      { action: 'read', resources: ['sub/.env'], save: ['*'] },
      { action: 'read', resources: ['a.txt'], save: ['*'] },
      { action: 'read', resources: ['a.txt'], save: ['*'] },
      { action: 'shell', resources: ['npm test'], save: ['npm test *'] },
      { action: 'shell', resources: ['git status --short'], save: ['git status *'] },
      { action: 'shell', resources: ['npm run build'], save: ['npm run build *'] },
      // One resource per command of a chain; a `cd` is no resource.
      { action: 'shell', resources: ['echo hi', 'ls -la'], save: ['echo *', 'ls *'] },
      { action: 'shell', resources: ['ls'], save: ['ls *'] },
      { action: 'shell', resources: ['FOO=1 npm test'], save: ['npm test *'] },
      { action: 'edit', resources: ['a.txt'], save: ['*'] },
      { action: 'edit', resources: ['out/new.txt'], save: ['*'] },
    ]);
    await instance.api('POST', `/api/session/${session.id as string}/interrupt`);
  });

  it('SPEC-PERM-02 (#86): a shell request names only the commands OpenCode checks: declarations and `cd` are left out of `resources`, the full command is only in the tool call', async () => {
    const { mock, sandbox, instance, stream } = await start({
      permissions: [rule('shell', '*', 'ask')],
    });
    const session = await createSession(instance, sandbox.work);
    const calls = [
      shell('export X=1; echo hi'),
      shell('declare Y=2; npm test'),
      shell('cd /tmp && ls'),
      shell('readonly Z=3 && echo ho'),
    ];
    const requests = await ask(instance, stream, mock, session.id, 'DECLARE', calls);
    const byCall = new Map(requests.map((request) => [request.source.id as string, request]));
    const started = eventsOf(stream, session.id).filter(
      (event) => event.type === 'session.tool.input.started',
    );
    const asked = started.map((event) => {
      const { resources, save } = byCall.get(event.data.id as string);
      return { resources, save };
    });
    // The request carries no command of its own: only the tool call has the whole command.
    for (const request of requests) {
      expect(Object.keys(request).sort()).toEqual([
        'action',
        'id',
        'resources',
        'save',
        'sessionID',
        'source',
      ]);
    }
    const called = eventsOf(stream, session.id)
      .filter((event) => event.type === 'session.tool.called')
      .map((event) => (event.data.input as { command?: string }).command);
    expect([...called].sort()).toEqual(calls.map((call) => call.args.command as string).sort());
    expect(asked).toEqual([
      { resources: ['echo hi'], save: ['echo *'] },
      { resources: ['npm test'], save: ['npm test *'] },
      { resources: ['ls'], save: ['ls *'] },
      { resources: ['echo ho'], save: ['echo *'] },
    ]);
    await instance.api('POST', `/api/session/${session.id as string}/interrupt`);
  });

  it("SPEC-PERM-02 (#138): the shell tool's input has `command`, `workdir`, `timeout` and `background`; OpenCode keeps any other key a model sends in the call's input and asks only about the command", async () => {
    const { mock, sandbox, instance, stream } = await start({
      permissions: [rule('shell', '*', 'ask')],
    });
    const session = await createSession(instance, sandbox.work);
    const input = { command: 'ls', foo: 'bar', workdir: sandbox.work, cwd: '/var' };
    const [request] = await ask(instance, stream, mock, session.id, 'KEYS', [
      { name: 'shell', args: input },
    ]);
    // What the model is told: the keys the card knows (`SHELL_KEYS` of permissions/command.ts).
    const tool = mock
      .turns()
      .flatMap((turn) => turn.body.tools ?? [])
      .find((each) => each.function.name === 'shell') as
      { function: { parameters?: { properties?: Record<string, unknown> } } } | undefined;
    expect(Object.keys(tool?.function.parameters?.properties ?? {}).sort()).toEqual([
      'background',
      'command',
      'timeout',
      'workdir',
    ]);
    // Other keys stay in the input: the card names them ("Also has").
    expect(request.resources).toEqual(['ls']);
    const called = eventsOf(stream, session.id).find(
      (event) => event.type === 'session.tool.called',
    );
    expect(called?.data.input).toEqual(input);
    await instance.api('POST', `/api/session/${session.id as string}/interrupt`);
  });

  it("SPEC-PERM-02 (#145): while a subagent's shell request is pending, `GET /api/session/{sessionID}/message/{messageID}` has its tool call, `running`, with the decoded input, each call `called` before its request is asked; the route of another session or an unknown message is 404", async () => {
    const { mock, sandbox, instance, stream } = await start({
      permissions: [rule('shell', '*', 'ask')],
    });
    const parent = await createSession(instance, sandbox.work);
    const calls = [shell('export X=1; npm test'), shell('cd sub && ls')];
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [
          {
            name: 'subagent',
            args: { agent: 'general', description: 'Child task', prompt: 'CHILD' },
          },
        ],
      },
      { kind: 'text', when: both(fromUser('PARENT'), afterTool), text: 'Started.' },
      { kind: 'text', when: fromUser('background-result'), text: 'Noted.' },
      { kind: 'tools', when: both(fromUser('CHILD'), notAfterTool), calls },
      { kind: 'text', when: both(fromUser('CHILD'), afterTool), text: 'Child done.' },
    );
    await prompt(instance, parent.id, { text: 'PARENT' });
    const requests = await eventually("the child's two requests", () => {
      const found = stream.events.filter(
        (event) => event.type === 'permission.asked' && event.data.sessionID !== parent.id,
      );
      return found.length === 2 ? found.map((event) => event.data) : undefined;
    });
    const [first] = requests;
    const child = first.sessionID as string;
    const messageID = first.source.messageID as string;
    // One step: the requests share the assistant message, each names its own call.
    expect(requests.map((request) => request.source.messageID)).toEqual([messageID, messageID]);
    const path = `/api/session/${child}/message/${messageID}`;
    const got = await instance.api('GET', path);
    expect(got.status).toBe(200);
    expect(got.body.data).toMatchObject({ id: messageID, type: 'assistant' });
    const tools = (got.body.data.content as any[]).filter((part) => part.type === 'tool');
    for (const request of requests) {
      const tool = tools.find((part) => part.id === request.source.id);
      const whole = request.resources[0] === 'npm test' ? 'export X=1; npm test' : 'cd sub && ls';
      expect(tool).toMatchObject({
        name: 'shell',
        state: { status: 'running', input: { command: whole } },
      });
    }
    // The requests are still pending: the load does not answer them.
    expect((await instance.api('GET', '/api/permission/request')).body.data).toHaveLength(2);
    // Each call of the step, the second one too, is called (`running`, its input whole) before
    // its permission is asked: a load once its request is there finds its call.
    const order = stream.events.filter((event) => event.data?.sessionID === child);
    for (const request of requests) {
      const called = order.findIndex(
        (event) => event.type === 'session.tool.called' && event.data.id === request.source.id,
      );
      const asked = order.findIndex(
        (event) => event.type === 'permission.asked' && event.data.id === request.id,
      );
      expect(called).toBeGreaterThanOrEqual(0);
      expect(called).toBeLessThan(asked);
    }
    // The message belongs to its session: another session's route, the parent's too, has none.
    const notFound = (sessionID: string, id: string) => ({
      status: 404,
      body: {
        _tag: 'MessageNotFoundError',
        sessionID,
        messageID: id,
        message: `Message not found: ${id}`,
      },
    });
    expect(
      await instance.api('GET', `/api/session/${parent.id as string}/message/${messageID}`),
    ).toEqual(notFound(parent.id, messageID));
    expect(await instance.api('GET', `/api/session/${child}/message/msg_unknown`)).toEqual(
      notFound(child, 'msg_unknown'),
    );
    await instance.api('POST', `/api/session/${parent.id as string}/interrupt`);
  });

  it('SPEC-PERM-02 (#86): a command runner is one resource with arity 1: `env sh x` asks for `env sh x`, saved as `env *`', async () => {
    const { mock, sandbox, instance, stream } = await start({
      permissions: [rule('shell', '*', 'ask')],
    });
    const session = await createSession(instance, sandbox.work);
    const calls = [shell('env sh x'), shell('nohup node x.js'), shell('python3 -c 1')];
    const requests = await ask(instance, stream, mock, session.id, 'RUNNER', calls);
    const byCall = new Map(requests.map((request) => [request.source.id as string, request]));
    const asked = eventsOf(stream, session.id)
      .filter((event) => event.type === 'session.tool.input.started')
      .map((event) => {
        const { resources, save } = byCall.get(event.data.id as string);
        return { resources, save };
      });
    expect(asked).toEqual([
      { resources: ['env sh x'], save: ['env *'] },
      { resources: ['nohup node x.js'], save: ['nohup *'] },
      { resources: ['python3 -c 1'], save: ['python3 *'] },
    ]);
    await instance.api('POST', `/api/session/${session.id as string}/interrupt`);
  });

  it("SPEC-PERM-02, SPEC-PERM-03: OpenCode's wildcard matches the whole resource, case-sensitively; `*` spans `/` and spaces, `?` one character, and a trailing ` *` may match nothing", async () => {
    const { mock, sandbox, instance, stream } = await start();
    mkdirSync(join(sandbox.work, 'src', 'deep'), { recursive: true });
    mkdirSync(join(sandbox.work, 'other', 'src'), { recursive: true });
    for (const file of ['src/a.ts', 'src/ab.ts', 'src/deep/b.ts', 'other/src/a.ts', 'a.ts']) {
      writeFileSync(join(sandbox.work, file), 'x\n');
    }
    writeFileSync(join(sandbox.work, 'Src.txt'), 'x\n');
    const paths = [
      'src/a.ts',
      'src/ab.ts',
      'src/deep/b.ts',
      'other/src/a.ts',
      'a.ts',
      '.env',
      'sub/.env',
      'Src.txt',
    ];
    const commands = ['echo hi', 'echo hi there', 'echo high', 'echo  hi', 'echo x hi', 'ECHO HI'];
    /**
     * A session with the rules `<action> * ask` and `<action> <pattern> allow`: resolves the
     * resources that ran without a request.
     */
    async function allowed(action: 'read' | 'shell', pattern: string): Promise<string[]> {
      const session = await createSession(instance, sandbox.work);
      const rules = [rule(action, '*', 'ask'), rule(action, pattern, 'allow')];
      const patched = await instance.api('PATCH', `/api/session/${session.id as string}`, {
        permissions: rules,
      });
      expect(patched.status).toBe(204);
      const resources = action === 'read' ? paths : commands;
      const calls = resources.map((resource) => (action === 'read' ? read : shell)(resource));
      const marker = `MATCH ${action} ${pattern}`;
      mock.script({ kind: 'tools', when: both(fromUser(marker), notAfterTool), calls });
      // Each call either asks or runs; the turn then waits for the requests.
      await prompt(instance, session.id, { text: marker });
      const settled = (event: OpenCodeEvent) =>
        ['permission.asked', 'session.tool.success', 'session.tool.failed'].includes(event.type);
      await eventually(`every call of "${marker}" asks or runs`, () =>
        eventsOf(stream, session.id).filter(settled).length === calls.length ? true : undefined,
      );
      const events = eventsOf(stream, session.id);
      const asking = new Set(
        events
          .filter((event) => event.type === 'permission.asked')
          .map((event) => event.data.source.id as string),
      );
      const ids = events
        .filter((event) => event.type === 'session.tool.input.started')
        .map((event) => event.data.id as string);
      await instance.api('POST', `/api/session/${session.id as string}/interrupt`);
      return resources.filter((_, index) => !asking.has(ids[index] ?? ''));
    }

    expect(await allowed('read', 'src/*')).toEqual(['src/a.ts', 'src/ab.ts', 'src/deep/b.ts']);
    expect(await allowed('read', '*.ts')).toEqual([
      'src/a.ts',
      'src/ab.ts',
      'src/deep/b.ts',
      'other/src/a.ts',
      'a.ts',
    ]);
    expect(await allowed('read', 'src/?.ts')).toEqual(['src/a.ts']);
    expect(await allowed('read', 's*')).toEqual([
      'src/a.ts',
      'src/ab.ts',
      'src/deep/b.ts',
      'sub/.env',
    ]);
    expect(await allowed('read', '.env')).toEqual(['.env']);
    expect(await allowed('read', '*/.env')).toEqual(['sub/.env']);
    expect(await allowed('read', '*')).toEqual(paths);
    expect(await allowed('shell', 'echo hi')).toEqual(['echo hi']);
    expect(await allowed('shell', 'echo hi *')).toEqual(['echo hi', 'echo hi there']);
    expect(await allowed('shell', 'echo hi*')).toEqual(['echo hi', 'echo hi there', 'echo high']);
    expect(await allowed('shell', 'echo *')).toEqual([
      'echo hi',
      'echo hi there',
      'echo high',
      'echo  hi',
      'echo x hi',
    ]);
    expect(await allowed('shell', '*')).toEqual(commands);
  });

  it('SPEC-PERM-02 AC-3, SPEC-PERM-08: `always` saves the `save` patterns as project approvals in the database, settles the pending requests they cover with `always`, and leaves opencode.json unchanged', async () => {
    const { mock, sandbox, instance, stream } = await start({
      permissions: [rule('shell', '*', 'ask')],
    });
    const config = join(sandbox.config, 'opencode', 'opencode.json');
    const before = readFileSync(config, 'utf8');
    const work = readdirSync(sandbox.work).sort();
    const session = await createSession(instance, sandbox.work);
    const requests = await ask(instance, stream, mock, session.id, 'ALWAYS', [
      shell('echo one'),
      shell('echo two'),
      shell('ls -la'),
      read('.env'),
    ]);
    const of = (resource: string) => requests.find((request) => request.resources[0] === resource);
    // A pending request of another session of the project that the saved pattern covers.
    const other = await createSession(instance, sandbox.work);
    const [elsewhere] = await ask(instance, stream, mock, other.id, 'ELSEWHERE', [
      shell('echo four'),
    ]);

    let from = stream.mark();
    expect((await reply(instance, of('echo one'), { decision: 'always' })).status).toBe(204);
    // `echo *` covers the other echo; the `ls` and the read stay pending.
    await eventually('the covered request is settled', () =>
      replies(stream, session.id, from).length === 2 ? true : undefined,
    );
    expect(replies(stream, session.id, from)).toEqual([
      { sessionID: session.id, requestID: of('echo one').id, reply: 'always' },
      { sessionID: session.id, requestID: of('echo two').id, reply: 'always' },
    ]);
    const pending = (await instance.api('GET', '/api/permission/request')).body.data as any[];
    expect(pending.map((request) => request.resources).sort()).toEqual([['.env'], ['ls -la']]);
    // The cascade reaches the pending requests of other sessions of the project too.
    await stream.waitFor(
      'the request of the other session is settled',
      (event) => event.type === 'permission.replied' && event.data.sessionID === other.id,
      { from },
    );
    expect(replies(stream, other.id, from)).toEqual([
      { sessionID: other.id, requestID: elsewhere.id, reply: 'always' },
    ]);
    expect((await executionEnd(stream, other.id, { from })).type).toBe(
      'session.execution.succeeded',
    );

    // `always` on a read saves `read *`: every read of the project, .env files included.
    from = stream.mark();
    await reply(instance, of('.env'), { decision: 'always' });
    await reply(instance, of('ls -la'), { decision: 'once' });
    expect((await executionEnd(stream, session.id, { from })).type).toBe(
      'session.execution.succeeded',
    );
    const saved = (await instance.api('GET', '/api/permission/saved')).body.data as any[];
    expect(saved.map(({ action, resource }) => ({ action, resource }))).toEqual(
      expect.arrayContaining([
        { action: 'shell', resource: 'echo *' },
        { action: 'read', resource: '*' },
      ]),
    );
    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({
      id: expect.stringMatching(/^psv_/),
      projectID: expect.any(String),
      time: { created: expect.any(Number), updated: expect.any(Number) },
    });
    // Nothing written to the config files.
    expect(readFileSync(config, 'utf8')).toBe(before);
    expect(readdirSync(join(sandbox.config, 'opencode'))).toEqual(['opencode.json']);
    expect(readdirSync(sandbox.work).sort()).toEqual(work);

    // The approvals apply to every session of the project and never reach a client.
    const next = await createSession(instance, sandbox.work);
    const [left] = await ask(
      instance,
      stream,
      mock,
      next.id,
      'NEXT',
      [shell('echo three'), read('sub/.env'), shell('ls')],
      1,
    );
    expect(left).toMatchObject({ action: 'shell', resources: ['ls'] });
    await reply(instance, left, { decision: 'once' });
    await executionEnd(stream, next.id);
    expect(eventsOf(stream, next.id).filter((event) => event.type === 'permission.asked')).toEqual([
      expect.objectContaining({ data: left }),
    ]);
  });

  // v0.4.0 probe P6 (#163): list and remove saved approvals.
  describe('SPEC-PERM-09 (P6): saved approvals of several projects', () => {
    /** An instance that asks for every shell command, a second folder (a second project) beside it. */
    async function twoProjects() {
      const { mock, sandbox, instance, stream } = await start({
        permissions: [rule('shell', '*', 'ask')],
      });
      const other = join(sandbox.root, 'other');
      mkdirSync(other);
      /** One session of `directory` runs `command`; the user answers "always" and the turn ends. */
      const approve = async (directory: string, marker: string, command: string) => {
        const session = await createSession(instance, directory);
        const from = stream.mark();
        const [request] = await ask(instance, stream, mock, session.id, marker, [shell(command)]);
        expect((await reply(instance, request, { decision: 'always' })).status).toBe(204);
        await executionEnd(stream, session.id, { from });
        return { session, request };
      };
      const list = async (query = '') =>
        (await instance.api('GET', `/api/permission/saved${query}`)).body.data as any[];
      const at = (directory: string) => `?location[directory]=${encodeURIComponent(directory)}`;
      return { mock, sandbox, instance, stream, other, approve, list, at };
    }

    it('GET lists the approvals of one project: those of the location (the instance folder by default) without `projectID`, those of `projectID` with it; an unknown or empty `projectID` gives none; a project without approvals gives []; a folder that does not exist is 404', async () => {
      const { sandbox, instance, other, approve, list, at } = await twoProjects();
      expect(await list()).toEqual([]);
      const a = await approve(sandbox.work, 'A1', 'echo one');
      await approve(sandbox.work, 'A2', 'ls');
      const b = await approve(other, 'B1', 'pwd');
      // Two projects in one database, told apart by the folder.
      expect(a.session.projectID).not.toBe(b.session.projectID);

      const shape = (entries: any[]) =>
        entries.map(({ action, resource }) => `${action} ${resource}`).sort();
      // Without `projectID`: the project of the location; never every project.
      expect(shape(await list())).toEqual(['shell echo *', 'shell ls *']);
      expect(shape(await list(at(sandbox.work)))).toEqual(['shell echo *', 'shell ls *']);
      expect(shape(await list(at(other)))).toEqual(['shell pwd *']);
      // With `projectID`: that project, whatever the location.
      expect(shape(await list(`?projectID=${a.session.projectID as string}`))).toEqual([
        'shell echo *',
        'shell ls *',
      ]);
      expect(shape(await list(`?projectID=${b.session.projectID as string}`))).toEqual([
        'shell pwd *',
      ]);
      for (const entry of await list(`?projectID=${b.session.projectID as string}`)) {
        expect(entry).toMatchObject({
          id: expect.stringMatching(/^psv_/),
          projectID: b.session.projectID,
          time: { created: expect.any(Number), updated: expect.any(Number) },
        });
      }
      expect(await list('?projectID=nope')).toEqual([]);
      expect((await instance.api('GET', '/api/permission/saved?projectID=')).status).toBe(200);
      // A folder that does not exist is no location: 404.
      expect(
        (await instance.api('GET', `/api/permission/saved${at('/nonexistent-folder')}`)).status,
      ).toBe(404);
    });

    it('DELETE /api/permission/saved/{id}: 204 for an entry, an unknown ID and a repeat alike, with no event; it removes across projects; the next request that entry covered asks again, the others stay allowed', async () => {
      const { mock, sandbox, instance, stream, other, approve, list, at } = await twoProjects();
      await approve(sandbox.work, 'A1', 'echo one');
      await approve(sandbox.work, 'A2', 'ls');
      await approve(other, 'B1', 'pwd');
      const [echo] = (await list()).filter((entry) => entry.resource === 'echo *');
      const [pwd] = await list(at(other));

      const from = stream.mark();
      expect(
        (await instance.api('DELETE', `/api/permission/saved/${echo.id as string}`)).status,
      ).toBe(204);
      // Again, an unknown ID and a malformed one: the same 204, nothing changes.
      for (const id of [echo.id as string, 'psv_unknown', 'nope']) {
        expect((await instance.api('DELETE', `/api/permission/saved/${id}`)).status).toBe(204);
      }
      // An entry of another project than the location's goes the same way.
      expect(
        (await instance.api('DELETE', `/api/permission/saved/${pwd.id as string}`)).status,
      ).toBe(204);
      expect((await list()).map((entry) => entry.resource)).toEqual(['ls *']);
      expect(await list(at(other))).toEqual([]);
      await sleep(300);
      // No event of any kind comes of it (F2: the list is read again after a removal).
      expect(stream.events.slice(from).map((event) => event.type)).toEqual([]);

      // `echo` asks again, `ls` does not.
      const session = await createSession(instance, sandbox.work);
      const [again] = await ask(instance, stream, mock, session.id, 'AGAIN', [shell('echo two')]);
      expect(again).toMatchObject({ action: 'shell', resources: ['echo two'], save: ['echo *'] });
      await instance.api('POST', `/api/session/${session.id as string}/interrupt`);
      await executionEnd(stream, session.id);
      const next = await createSession(instance, sandbox.work);
      const marker = stream.mark();
      mock.script(
        { kind: 'tools', when: both(fromUser('LS'), notAfterTool), calls: [shell('ls -l')] },
        { kind: 'text', when: both(fromUser('LS'), afterTool), text: 'Done.' },
      );
      await prompt(instance, next.id, { text: 'LS' });
      expect((await executionEnd(stream, next.id, { from: marker })).type).toBe(
        'session.execution.succeeded',
      );
      expect(eventsOf(stream, next.id, marker).map((event) => event.type)).not.toContain(
        'permission.asked',
      );
    });

    it('500 saved approvals from one request are listed at once (about 95 kB, one call) and removed one by one, eight at a time, until none is left', async () => {
      const { sandbox, instance, approve, list } = await twoProjects();
      const commands = Array.from({ length: 500 }, (_, index) => `cmd${String(index)} x`);
      await approve(sandbox.work, 'BIG', commands.join('; '));
      const saved = await list();
      expect(saved).toHaveLength(500);
      expect(new Set(saved.map((entry) => entry.resource))).toEqual(
        new Set(commands.map((command) => `${command.split(' ')[0]!} *`)),
      );
      expect(JSON.stringify(saved).length).toBeLessThan(150_000);
      const queue = saved.map((entry) => entry.id as string);
      const statuses: number[] = [];
      await Promise.all(
        Array.from({ length: 8 }, async () => {
          for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
            statuses.push((await instance.api('DELETE', `/api/permission/saved/${id}`)).status);
          }
        }),
      );
      expect(statuses).toHaveLength(500);
      expect(new Set(statuses)).toEqual(new Set([204]));
      expect(await list()).toEqual([]);
    });
  });

  describe('SPEC-PERM-05: questions as forms', () => {
    const question = (header: string, multiple?: boolean) => ({
      question: `${header}?`,
      header,
      options: [
        { label: 'A', description: 'first' },
        { label: 'B', description: 'second' },
        { label: 'C', description: 'third' },
      ],
      ...(multiple === undefined ? {} : { multiple }),
    });
    const options = [
      { value: 'A', label: 'A', description: 'first' },
      { value: 'B', label: 'B', description: 'second' },
      { value: 'C', label: 'C', description: 'third' },
    ];

    /** A session whose model asks `questions` and answers "Thanks." afterwards. */
    async function asking(questions: unknown[]) {
      const { mock, sandbox } = await prepare();
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      const session = await createSession(instance, sandbox.work);
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser('ASK'), notAfterTool),
          calls: [{ name: 'question', args: { questions } }],
        },
        { kind: 'text', when: both(fromUser('ASK'), afterTool), text: 'Thanks.' },
      );
      await prompt(instance, session.id, { text: 'ASK' });
      const created = await stream.waitFor(
        'form.created',
        (event) => event.type === 'form.created',
      );
      const form = created.data.form;
      const path = `/api/session/${session.id as string}/form/${form.id as string}`;
      return { mock, instance, stream, session, form, path };
    }

    const settled = (id: string) => ({
      status: 409,
      body: { _tag: 'FormAlreadySettledError', id, message: `Form already settled: ${id}` },
    });

    it('a question is a `string` field with its options and `custom: true`, with `multiple: true` a `multiselect` field; answered forms are settled (409)', async () => {
      const { mock, instance, stream, session, form, path } = await asking([
        question('Pick'),
        question('Many', true),
        question('One', false),
      ]);
      expect(form).toEqual({
        id: expect.stringMatching(/^frm_/),
        sessionID: session.id,
        title: 'Questions',
        metadata: {
          kind: 'question',
          tool: { messageID: expect.stringMatching(/^msg_/), id: expect.any(String) },
        },
        fields: [
          {
            key: 'q0',
            title: 'Pick',
            description: 'Pick?',
            type: 'string',
            options,
            custom: true,
          },
          {
            key: 'q1',
            title: 'Many',
            description: 'Many?',
            type: 'multiselect',
            options,
            custom: true,
          },
          { key: 'q2', title: 'One', description: 'One?', type: 'string', options, custom: true },
        ],
      });
      const answer = { q0: 'B', q1: ['A', 'C'], q2: 'My own answer' };
      expect((await instance.api('POST', `${path}/reply`, { answer })).status).toBe(204);
      const replied = await stream.waitFor(
        'form.replied',
        (event) => event.type === 'form.replied',
      );
      expect(replied.data).toEqual({ id: form.id, sessionID: session.id, answer });
      expect((await executionEnd(stream, session.id)).type).toBe('session.execution.succeeded');
      expect(mock.turns().find(both(fromUser('ASK'), afterTool))?.text).toContain('My own answer');
      expect(await instance.api('POST', `${path}/reply`, { answer })).toEqual(settled(form.id));
      expect(await instance.api('DELETE', path)).toEqual(settled(form.id));
    });

    it('a wrong type or an unknown field is 400 FormInvalidAnswerError and the form stays pending; missing fields and values outside the options are accepted; an unknown form is 404', async () => {
      const { mock, instance, stream, session, form, path } = await asking([
        question('Pick'),
        question('Many', true),
      ]);
      const invalid = (message: string) => ({
        status: 400,
        body: { _tag: 'FormInvalidAnswerError', id: form.id, message },
      });
      const send = (answer: unknown) => instance.api('POST', `${path}/reply`, { answer });
      expect(await send({ q0: 3, q1: ['A'] })).toEqual(
        invalid('Expected string for form field: q0'),
      );
      expect(await send({ q0: ['A'], q1: ['A'] })).toEqual(
        invalid('Expected string for form field: q0'),
      );
      expect(await send({ q0: 'A', q1: 'A' })).toEqual(
        invalid('Expected string array for form field: q1'),
      );
      expect(await send({ q0: 'A', q1: ['A'], other: 'x' })).toEqual(
        invalid('Unknown form field: other'),
      );
      expect(await instance.api('POST', `${path}/reply`, {})).toMatchObject({
        status: 400,
        body: { _tag: 'InvalidRequestError' },
      });
      expect((await instance.api('GET', `/api/session/${session.id as string}/form`)).body).toEqual(
        { data: [form] },
      );
      for (const unknown of [
        instance.api('POST', `/api/session/${session.id as string}/form/frm_unknown/reply`, {
          answer: {},
        }),
        instance.api('DELETE', `/api/session/${session.id as string}/form/frm_unknown`),
      ]) {
        expect(await unknown).toEqual({
          status: 404,
          body: {
            _tag: 'FormNotFoundError',
            id: 'frm_unknown',
            message: 'Form not found: frm_unknown',
          },
        });
      }
      // No field is required, and the options are suggestions (`custom`).
      expect((await send({ q0: 'Z' })).status).toBe(204);
      const replied = await stream.waitFor(
        'form.replied',
        (event) => event.type === 'form.replied',
      );
      expect(replied.data.answer).toEqual({ q0: 'Z' });
      expect((await executionEnd(stream, session.id)).type).toBe('session.execution.succeeded');
      expect(mock.turns().find(both(fromUser('ASK'), afterTool))?.text).toContain(
        '"Many?"="Unanswered"',
      );
    });

    it('a dismiss with a message: form.cancelled, the call fails with the message and the turn goes on', async () => {
      const { mock, instance, stream, session, form, path } = await asking([question('Pick')]);
      const from = stream.mark();
      const dismissed = await instance.api(
        'DELETE',
        `${path}?message=${encodeURIComponent('Not now.')}`,
      );
      expect(dismissed.status).toBe(204);
      const cancelled = await stream.waitFor(
        'form.cancelled',
        (event) => event.type === 'form.cancelled',
        { from },
      );
      // The event has no message; the form record has it.
      expect(cancelled.data).toEqual({ id: form.id, sessionID: session.id });
      const failed = await stream.waitFor(
        'the question call failed',
        (event) => event.type === 'session.tool.failed' && event.data.id === form.metadata.tool.id,
        { from },
      );
      expect(failed.data.error).toEqual({ type: 'tool.execution', message: 'Not now.' });
      expect((await executionEnd(stream, session.id, { from })).type).toBe(
        'session.execution.succeeded',
      );
      expect(mock.turns().find(both(fromUser('ASK'), afterTool))?.text).toContain('Not now.');
      expect((await instance.api('GET', path)).body.data).toMatchObject({
        id: form.id,
        state: { status: 'cancelled', message: 'Not now.' },
      });
      expect(await instance.api('DELETE', path)).toEqual(settled(form.id));
      expect(await instance.api('POST', `${path}/reply`, { answer: {} })).toEqual(settled(form.id));
    });

    it('a dismiss without a message declines the call and ends the execution as interrupted', async () => {
      const { mock, instance, stream, session, form, path } = await asking([question('Pick')]);
      const from = stream.mark();
      expect((await instance.api('DELETE', path)).status).toBe(204);
      const end = await executionEnd(stream, session.id, { from });
      // `shutdown` up to 2.4.4, `user` from 2.4.5 on (#427).
      expect(end).toMatchObject({
        type: 'session.execution.interrupted',
        data: { reason: atLeast(version, '2.4.5') ? 'user' : 'shutdown' },
      });
      const failed = eventsOf(stream, session.id, from).find(
        (event) => event.type === 'session.tool.failed' && event.data.id === form.metadata.tool.id,
      );
      expect(failed?.data.error).toEqual({
        type: 'aborted',
        message: 'The user dismissed this question',
      });
      expect(mock.turns().some(both(fromUser('ASK'), afterTool))).toBe(false);
    });
  });
});
