// Probes for v0.8.0 (#389, part of #19): what OpenCode does with the todo tool, before #391 turns
// it on (SPEC-CFG-01) and #392 shows the list (SPEC-CHAT-13). Each pins one finding of the plan
// (P5, P6) and fails when a version changes it; docs/specs/client-instructions-config.md and
// chat-editor.md ("Probe results") cite the test names by their start. The probes of the
// instruction files (P1 to P4) are in probes-instructions.test.ts.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanUp, createSession, eventsOf, prepare, runTurn, startOpencode } from './harness';
import { configContent, history, startWith, textOf } from './instance-config';
import { both, fromUser, type LoggedRequest, notAfterTool, subagentCall } from './mock-llm';
import { childRequests, git, requireGit, settle, toolNames } from './subagents';
import { TARGETS } from './versions';

afterEach(cleanUp);

describe.each(TARGETS)('OpenCode $version', ({ binary }) => {
  // -----------------------------------------------------------------------------------------------
  // P5: the todo tool on and off
  // -----------------------------------------------------------------------------------------------

  const cases: {
    name: string;
    env?: Record<string, string>;
    user?: boolean;
    project?: boolean;
    on: boolean;
  }[] = [
    { name: 'nothing set', on: false },
    { name: 'the user config false', user: false, on: false },
    {
      name: 'OPENCODE_CONFIG_CONTENT true',
      env: configContent({ experimental: { todo: true } }),
      on: true,
    },
    { name: 'OPENCODE_FLAGS=todo', env: { OPENCODE_FLAGS: 'todo' }, on: true },
    { name: 'the user config true', user: true, on: true },
    { name: 'the project config true', project: true, on: true },
    {
      name: 'OPENCODE_CONFIG_CONTENT true over the user config false',
      env: configContent({ experimental: { todo: true } }),
      user: false,
      on: true,
    },
    {
      name: 'OPENCODE_CONFIG_CONTENT true over the project config false',
      env: configContent({ experimental: { todo: true } }),
      project: false,
      on: true,
    },
    {
      name: 'OPENCODE_FLAGS=todo over the user config false',
      env: { OPENCODE_FLAGS: 'todo' },
      user: false,
      on: true,
    },
    {
      name: 'OPENCODE_FLAGS=todo over the project config false',
      env: { OPENCODE_FLAGS: 'todo' },
      project: false,
      on: true,
    },
    {
      name: 'OPENCODE_FLAGS=todo over OPENCODE_CONFIG_CONTENT false',
      env: { OPENCODE_FLAGS: 'todo', ...configContent({ experimental: { todo: false } }) },
      on: true,
    },
  ];

  it.each(cases)(
    'P5 (SPEC-CFG-01 AC-2, AC-3, F6): $name: `todowrite` is offered to the parent and to its subagent: $on (no `todoread`)',
    async ({ env, user, project, on }) => {
      const { mock, sandbox } = await prepare({
        config: user === undefined ? {} : { experimental: { todo: user } },
      });
      if (project !== undefined) {
        writeFileSync(
          join(sandbox.work, 'opencode.json'),
          JSON.stringify({ experimental: { todo: project } }),
        );
      }
      const instance = await startOpencode({ binary, sandbox, env });
      const stream = await instance.events();
      const id = (await createSession(instance, sandbox.work)).id as string;
      mock.script({
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [subagentCall('KID')],
      });
      await runTurn(instance, stream, id, 'PARENT');
      await settle(instance);
      const todo = (request: LoggedRequest | undefined) =>
        toolNames(request).filter((name) => name.includes('todo'));
      const children = childRequests(mock);
      expect(children).toHaveLength(1);
      expect(todo(mock.turns()[0])).toEqual(on ? ['todowrite'] : []);
      expect(todo(children[0])).toEqual(on ? ['todowrite'] : []);
      // `GET /api/config` shows the key of each layer; OPENCODE_FLAGS is in none of them.
      const documents = (
        await instance.api(
          'GET',
          `/api/config?location[directory]=${encodeURIComponent(sandbox.work)}`,
        )
      ).body as any[];
      const values = documents
        .filter((entry) => entry.info?.experimental?.todo !== undefined)
        .map((entry) => entry.info.experimental.todo as boolean);
      const expected = [
        ...(user === undefined ? [] : [user]),
        ...(project === undefined ? [] : [project]),
        ...(env?.OPENCODE_CONFIG_CONTENT
          ? [JSON.parse(env.OPENCODE_CONFIG_CONTENT).experimental.todo as boolean]
          : []),
      ];
      expect(values).toEqual(expected);
    },
  );

  // -----------------------------------------------------------------------------------------------
  // P6: the todo tool's input and result
  // -----------------------------------------------------------------------------------------------

  it('P6 (SPEC-CHAT-13, F5): `todowrite` takes `{todos: [{content, status}]}` (status pending, in_progress, completed or cancelled; both required); its result has `metadata: {todos, truncated: false}` with `{content, status}` of each item (other keys dropped from it, kept in `input`) for 0, 1, 20, 500 and 5,000 items and an item of 10,000 and 100,000 characters; a bad input fails as `tool.execution` without metadata; the events come in the order input.started, input.ended, called, success or failed; the history parts have `status` `completed` or `error`; there is no todo route and no todo event', async () => {
    const { mock, instance, stream, id } = await startWith(
      binary,
      () => ({ experimental: { todo: true } }),
      {
        big: true,
      },
    );
    const definition = mock
      .turns()[0]
      ?.body.tools?.find((tool) => tool.function.name === 'todowrite') as any;
    expect(definition.function.parameters).toEqual({
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string', description: expect.any(String) },
              status: {
                type: 'string',
                enum: ['pending', 'in_progress', 'completed', 'cancelled'],
                description: expect.any(String),
              },
            },
            required: ['content', 'status'],
            additionalProperties: false,
          },
          description: expect.any(String),
        },
      },
      required: ['todos'],
      additionalProperties: false,
    });

    const STATUSES = ['pending', 'in_progress', 'completed', 'cancelled'];
    const items = (n: number, size = 0) =>
      Array.from({ length: n }, (_, index) => ({
        content: size ? 'L'.repeat(size) : `item ${String(index)}`,
        status: STATUSES[index % 4]!,
      }));
    const good: { name: string; todos: Record<string, unknown>[]; summary: RegExp }[] = [
      { name: '0 items', todos: [], summary: /^Todos cleared$/ },
      {
        name: '1 item',
        todos: [{ content: 'one', status: 'in_progress' }],
        summary: /^Todos updated: 0\/1 completed, 1 in progress\. In progress: "one"$/,
      },
      { name: '20 items', todos: items(20), summary: /^Todos updated: 5\/20 completed/ },
      { name: '500 items', todos: items(500), summary: /^Todos updated: 125\/500 completed/ },
      { name: '5,000 items', todos: items(5000), summary: /^Todos updated: 1250\/5000 completed/ },
      {
        name: 'an item of 10,000 characters',
        todos: items(1, 10_000),
        summary: /^Todos updated: 0\/1 completed, 1 pending$/,
      },
      {
        name: 'an item of 100,000 characters',
        todos: items(1, 100_000),
        summary: /^Todos updated: 0\/1 completed, 1 pending$/,
      },
      {
        name: 'an empty text',
        todos: [{ content: '', status: 'pending' }],
        summary: /^Todos updated: 0\/1 completed, 1 pending$/,
      },
      {
        name: 'other keys',
        todos: [{ content: 'x', status: 'pending', priority: 'high', id: 'a1' }],
        summary: /^Todos updated: 0\/1 completed, 1 pending$/,
      },
    ];
    const bad: { name: string; input: Record<string, unknown>; message: string }[] = [
      {
        name: 'an unknown status',
        input: { todos: [{ content: 'x', status: 'blocked' }] },
        message:
          '- todos[0].status: Expected "pending" | "in_progress" | "completed" | "cancelled"',
      },
      {
        name: 'no status',
        input: { todos: [{ content: 'x' }] },
        message: '- todos[0].status: Missing key',
      },
      { name: 'todos no array', input: { todos: 'x' }, message: '- todos: Expected array' },
      { name: 'no todos', input: {}, message: '- todos: Missing key' },
    ];
    const call = async (name: string, input: Record<string, unknown>) => {
      mock.script({
        kind: 'tools',
        when: both(fromUser(`TODO ${name}`), notAfterTool),
        calls: [{ name: 'todowrite', args: input }],
      });
      const from = stream.mark();
      await runTurn(instance, stream, id, `TODO ${name}`);
      return eventsOf(stream, id, from).filter((event) => event.type.startsWith('session.tool.'));
    };
    for (const { name, todos, summary } of good) {
      const events = await call(name, { todos });
      expect(
        events.map((event) => event.type),
        name,
      ).toEqual([
        'session.tool.input.started',
        'session.tool.input.ended',
        'session.tool.called',
        'session.tool.success',
      ]);
      const success = events.at(-1)!.data;
      expect(events[2]?.data.input, name).toEqual({ todos });
      expect(success.metadata, name).toEqual({
        todos: todos.map(({ content, status }) => ({ content, status })),
        truncated: false,
      });
      expect(success.content, name).toEqual([
        { type: 'text', text: expect.stringMatching(summary) },
      ]);
    }
    for (const { name, input, message } of bad) {
      const events = await call(name, input);
      expect(
        events.map((event) => event.type),
        name,
      ).toEqual([
        'session.tool.input.started',
        'session.tool.input.ended',
        'session.tool.called',
        'session.tool.failed',
      ]);
      const failed = events.at(-1)!.data;
      expect(failed.error.type, name).toBe('tool.execution');
      expect(failed.error.message, name).toContain('Invalid arguments for tool "todowrite"');
      expect(failed.error.message, name).toContain(message);
      expect(failed.metadata, name).toBeUndefined();
    }
    // The history has the same parts: `completed` with input, content and metadata; `error` with
    // input and error.
    const parts = (await history(instance, id))
      .flatMap((message) => (message.content ?? []) as any[])
      .filter((part) => part.type === 'tool' && part.name === 'todowrite');
    expect(parts).toHaveLength(good.length + bad.length);
    expect(parts.slice(0, good.length).map((part) => Object.keys(part.state).toSorted())).toEqual(
      good.map(() => ['content', 'input', 'metadata', 'status']),
    );
    expect(parts.slice(good.length).map((part) => Object.keys(part.state).toSorted())).toEqual(
      bad.map(() => ['error', 'input', 'status']),
    );
    expect(parts.map((part) => part.state.status)).toEqual([
      ...good.map(() => 'completed'),
      ...bad.map(() => 'error'),
    ]);

    // No todo API: no route and no event type of its own in `/openapi.json`, and no todo event on
    // the stream; the list exists only as these tool parts.
    const document = await instance.api('GET', '/openapi.json');
    expect(document.status).toBe(200);
    expect(Object.keys(document.body.paths as object).filter((path) => /todo/i.test(path))).toEqual(
      [],
    );
    const eventTypes = (document.body.components.schemas.V2Event.anyOf as { $ref: string }[]).map(
      (entry) => entry.$ref.replace('#/components/schemas/', ''),
    );
    expect(eventTypes).toContain('session.tool.success');
    expect(eventTypes.filter((type) => /todo/i.test(type))).toEqual([]);
    expect(stream.events.filter((event) => /todo/i.test(event.type))).toEqual([]);
  });

  it("P6 (SPEC-CHAT-13, F5): a subagent's list is in its own session only; a staged revert keeps the reverted `todowrite` parts in `GET .../message` (the boundary is `revert.messageID`); after a compaction the parts stay in the history and the model gets the summary, with the latest list only as text of its recent context, and the history has a `compaction` message", async () => {
    requireGit();
    const { mock, instance, stream, id } = await startWith(binary, (box) => {
      git(box.work, 'init', '-q', '-b', 'main');
      return { experimental: { todo: true } };
    });
    const list = (tag: string) => ({
      todos: [
        { content: `${tag} a`, status: 'completed' },
        { content: `${tag} b`, status: 'in_progress' },
      ],
    });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [{ name: 'todowrite', args: list('parent') }, subagentCall('KID')],
      },
      {
        kind: 'tools',
        when: both(fromUser('KID'), notAfterTool),
        calls: [{ name: 'todowrite', args: list('child') }],
      },
    );
    await runTurn(instance, stream, id, 'PARENT');
    await settle(instance);
    const child = stream.events.find(
      (event) => event.type === 'session.created' && event.data.parentID === id,
    )?.data.sessionID as string;
    const lists = async (session: string) =>
      (await history(instance, session))
        .flatMap((message) => (message.content ?? []) as any[])
        .filter((part) => part.type === 'tool' && part.name === 'todowrite')
        .map((part) =>
          (part.state.input.todos as { content: string }[]).map((item) => item.content),
        );
    expect(await lists(id)).toEqual([['parent a', 'parent b']]);
    expect(await lists(child)).toEqual([['child a', 'child b']]);
    expect(
      eventsOf(stream, child)
        .filter((event) => event.type === 'session.tool.success')
        .map((event) => event.data.metadata),
    ).toEqual([{ todos: list('child').todos, truncated: false }]);

    // A second list, then a staged revert to before it: the parts stay listed.
    mock.script({
      kind: 'tools',
      when: both(fromUser('SECOND'), notAfterTool),
      calls: [{ name: 'todowrite', args: list('second') }],
    });
    await runTurn(instance, stream, id, 'SECOND');
    const second = (await history(instance, id)).find(
      (message) => message.type === 'user' && message.text === 'SECOND',
    )?.id as string;
    const staged = await instance.api('POST', `/api/session/${id}/revert/stage`, {
      messageID: second,
      files: true,
    });
    expect(staged.status).toBe(200);
    expect((await instance.api('GET', `/api/session/${id}`)).body.data.revert).toMatchObject({
      messageID: second,
    });
    expect(await lists(id)).toEqual([
      ['parent a', 'parent b'],
      ['second a', 'second b'],
    ]);
    expect((await instance.api('DELETE', `/api/session/${id}/revert`)).status).toBeLessThan(300);

    // A compaction: the parts stay in the history; the model gets the summary.
    mock.script({
      kind: 'text',
      when: (request) => request.text.includes('You MUST use this format for your response'),
      text: '## Objective\nDo the thing.',
    });
    const from = stream.mark();
    expect((await instance.api('POST', `/api/session/${id}/compact`, {})).status).toBe(200);
    await stream.waitFor(
      'the compaction ended',
      (event) => event.type === 'session.compaction.ended' && event.data.sessionID === id,
      { from },
    );
    await settle(instance);
    expect(await lists(id)).toEqual([
      ['parent a', 'parent b'],
      ['second a', 'second b'],
    ]);
    const before = mock.turns().length;
    await runTurn(instance, stream, id, 'AFTER');
    const request = mock.turns()[before];
    // The model gets the summary, no tool call and no tool result of its own: the latest list
    // reaches it as text in the summary's recent context (the last turn), an older one not at all.
    expect(request?.body.messages?.map((message) => message.role)).toEqual([
      'system',
      'user',
      'user',
    ]);
    const checkpoint = textOf(request?.body.messages?.[1]?.content);
    expect(checkpoint).toContain('<conversation-checkpoint>');
    const recent = checkpoint.slice(checkpoint.indexOf('<recent-context>'));
    expect(recent).toContain(
      `[Assistant tool call]: todowrite(${JSON.stringify(list('second'))})\n[Tool result]: Todos updated: 1/2 completed, 1 in progress. In progress: "second b"`,
    );
    expect(request?.text).not.toContain('parent a');
    // The history has the compaction as a message of its own.
    expect((await history(instance, id)).map((message) => message.type)).toContain('compaction');
  });
});
