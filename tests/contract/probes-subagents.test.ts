// Probes for the subagent work of v0.6.0 (#297, part of #17), part 1: the tree of child sessions and
// its depth (P1), and the `subagent` call (P2). The subagent block, the pill and list, the tree in
// the Sessions view, the subagent's chat editor and the changes of subagents (SPEC-SUB-01 to -07,
// SPEC-SES-01, SPEC-CHG-10, FR-SUB-01 to -07, FR-CHAT-08, -21, FR-CHG-11, -17.2) build on what the
// four files `probes-subagents*.test.ts` pin; docs/specs/subagents.md ("Settled by the probes")
// names each result with its test. The test names are cited by their start.
//
// A child needs no extra setup, but depth 2 and more does: OpenCode gives a subagent the
// `subagent` tool only when the configuration allows it (P1), so every probe that nests sets
// `experimental.subagent_depth` and a `subagent` rule (`deepConfig` in `subagents.ts`).
import { afterEach, describe, expect, it } from 'vitest';
import { cleanUp, createSession, eventually, eventsOf, prompt, typesOf } from './harness';
import { both, fromUser, notAfterTool, subagentCall } from './mock-llm';
import {
  asked,
  CHILD_PREFIX,
  callEnded,
  childrenOf,
  depthConfig,
  fromParent,
  gate,
  lastUser,
  messages,
  record,
  resultsOf,
  settle,
  startWorld,
  toolNames,
  waitChildren,
  wrapper,
} from './subagents';
import { TARGETS } from './versions';

afterEach(cleanUp);

describe.each(TARGETS)('OpenCode $version', ({ binary }) => {
  const start = (config: Record<string, unknown> = {}) => startWorld(binary, config);

  // ---------------------------------------------------------------------------------------------
  // P1: the tree and its depth
  // ---------------------------------------------------------------------------------------------

  describe('P1 (SPEC-SUB-01, SPEC-SES-01): the tree', () => {
    it.each([{ n: 0 }, { n: 1 }, { n: 5 }, { n: 50 }])(
      "$n `subagent` calls in one step make $n child sessions of the root: each record has `parentID`, `agent`, the call's `description` as `title`, the root's `location` and `time.created`, and no `model`; `GET /api/session?parentID=` lists them, `parentID=null` only the root; the call is `called` before its child is created, and the child before the call's first `session.tool.progress`",
      async ({ n }) => {
        const { mock, sandbox, instance, stream, parent } = await start();
        if (n > 0) {
          mock.script({
            kind: 'tools',
            when: fromParent,
            calls: Array.from({ length: n }, (_, index) => subagentCall(`T${String(index)}Z`)),
          });
        }
        await prompt(instance, parent, { text: 'PARENT' });
        if (n > 0) {
          await eventually(
            `${String(n)} results`,
            () => (resultsOf(stream, parent).length === n ? true : undefined),
            60_000,
          );
        }
        await settle(instance);

        const children = childrenOf(stream, parent);
        expect(children).toHaveLength(n);
        expect(new Set(children).size).toBe(n);
        for (const id of children) {
          const child = await record(instance, id);
          expect(child).toMatchObject({
            id,
            parentID: parent,
            agent: 'general',
            title: 'Child task',
            location: { directory: sandbox.work },
            outcome: 'succeeded',
          });
          expect(child.time.created).toEqual(expect.any(Number));
          expect(child).not.toHaveProperty('model');
        }

        const list = await instance.api('GET', `/api/session?parentID=${parent}`);
        expect(list.status).toBe(200);
        expect((list.body.data as any[]).map((session) => session.id).toSorted()).toEqual(
          children.toSorted(),
        );
        expect(Object.keys(list.body.cursor)).toEqual(['previous', 'next']);
        const limited = await instance.api('GET', `/api/session?parentID=${parent}&limit=2`);
        expect(limited.body.data).toHaveLength(Math.min(2, n));
        const roots = await instance.api('GET', '/api/session?parentID=null&limit=500');
        expect((roots.body.data as any[]).map((session) => session.id)).toEqual([parent]);
        const all = await instance.api('GET', '/api/session?limit=500');
        expect(all.body.data).toHaveLength(n + 1);

        // One result of each child in the parent's history, every child once.
        const synthetic = (await messages(instance, parent)).filter((m) => m.type === 'synthetic');
        expect(synthetic.map((message) => message.metadata.childID).toSorted()).toEqual(
          children.toSorted(),
        );

        const order = stream.events;
        const calls = order.filter(
          (event) => event.type === 'session.tool.called' && event.data.sessionID === parent,
        );
        expect(calls).toHaveLength(n);
        const firstProgress = new Map<string, number>();
        order.forEach((event, index) => {
          if (event.type === 'session.tool.progress' && event.data.sessionID === parent) {
            if (!firstProgress.has(event.data.id as string))
              firstProgress.set(event.data.id as string, index);
          }
        });
        expect(firstProgress.size).toBe(n);
        for (const call of calls) {
          const progress = order[firstProgress.get(call.data.id as string)!]!;
          const child = progress.data.metadata.sessionID as string;
          expect(progress.data.metadata).toEqual({ sessionID: child, status: 'running' });
          const created = order.findIndex(
            (event) => event.type === 'session.created' && event.data.sessionID === child,
          );
          expect(order.indexOf(call)).toBeLessThan(created);
          expect(created).toBeLessThan(order.indexOf(progress));
        }
      },
      180_000,
    );

    it.each([
      {
        name: 'the default (1)',
        config: {},
        sessions: 2,
        childTool: false,
        error: /No tool named "subagent" is currently available/,
      },
      {
        name: '2, without a `subagent` rule',
        config: { experimental: { subagent_depth: 2 } },
        sessions: 2,
        childTool: false,
        error: /No tool named "subagent" is currently available/,
      },
      {
        name: '0',
        config: { experimental: { subagent_depth: 0 } },
        sessions: 1,
        childTool: undefined,
        error: /Subagent depth limit reached \(0\)\. Increase "experimental\.subagent_depth"/,
      },
      {
        name: '1, with a `subagent` rule',
        config: depthConfig(1),
        sessions: 2,
        childTool: true,
        error: /Subagent depth limit reached \(1\)/,
      },
      {
        name: '2, with a `subagent` rule',
        config: depthConfig(2),
        sessions: 3,
        childTool: true,
        error: /Subagent depth limit reached \(2\)/,
      },
      {
        name: '10, with a `subagent` rule',
        config: depthConfig(10),
        sessions: 5,
        childTool: true,
        error: undefined,
      },
    ])(
      '`experimental.subagent_depth` $name: a chain of four subagents gets $sessions sessions including the root; a child has the `subagent` tool only with a `subagent` rule, and a call beyond the depth or without the tool fails (`tool.failed`)',
      async ({ config, sessions, childTool, error }) => {
        const { mock, instance, stream, parent } = await start(config);
        mock.script(
          { kind: 'tools', when: fromParent, calls: [subagentCall('LVL1X')] },
          {
            kind: 'tools',
            when: both(fromUser('LVL1X'), notAfterTool),
            calls: [subagentCall('LVL2X')],
          },
          {
            kind: 'tools',
            when: both(fromUser('LVL2X'), notAfterTool),
            calls: [subagentCall('LVL3X')],
          },
          {
            kind: 'tools',
            when: both(fromUser('LVL3X'), notAfterTool),
            calls: [subagentCall('LVL4X')],
          },
        );
        await prompt(instance, parent, { text: 'PARENT' });
        await settle(instance);

        const all = (await instance.api('GET', '/api/session?limit=500')).body.data as any[];
        expect(all).toHaveLength(sessions);
        const depth = (id: string): number => {
          const found = all.find((session) => session.id === id);
          return found?.parentID ? 1 + depth(found.parentID as string) : 0;
        };
        expect(Math.max(...all.map((session) => depth(session.id as string)))).toBe(sessions - 1);

        expect(toolNames(mock.turns().find(fromUser('PARENT')))).toEqual(
          expect.arrayContaining(['subagent', 'question']),
        );
        if (childTool !== undefined) {
          const first = mock.turns().find(fromUser('LVL1X'));
          expect(toolNames(first).includes('subagent')).toBe(childTool);
          // The `question` tool is offered to a child only with a rule of its own.
          expect(toolNames(first).includes('question')).toBe(false);
        }
        const failed = stream.events
          .filter((event) => event.type === 'session.tool.failed')
          .map((event) => event.data.error);
        expect(failed).toEqual(
          error ? [{ type: 'tool.execution', message: expect.stringMatching(error) }] : [],
        );
      },
      120_000,
    );
  });

  // ---------------------------------------------------------------------------------------------
  // P2: the call
  // ---------------------------------------------------------------------------------------------

  describe('P2 (SPEC-SUB-02): the call', () => {
    it('the input of a call arrives whole: even with the arguments streamed in 9-character deltas there is no `session.tool.input.delta`; `input.started` has only the name, `input.ended` the text of the input, `called` the parsed input (`agent`, `description`, `prompt`); then the child, the first `progress` (`metadata {sessionID, status: "running"}`) and `success` (`metadata` with `truncated: false`, a text naming the child); the durable call keeps input and metadata', async () => {
      const { mock, instance, stream, parent } = await start();
      const input = {
        agent: 'general',
        description: 'Find the config loader',
        prompt: 'PROMPT-OF-THE-CHILD-X',
      };
      mock.script({
        kind: 'tools',
        when: fromParent,
        argChunk: 9,
        calls: [subagentCall(input.prompt, { description: input.description })],
      });
      await prompt(instance, parent, { text: 'PARENT' });
      await eventually('the result', () =>
        resultsOf(stream, parent).length > 0 ? true : undefined,
      );
      await settle(instance);
      const [child] = await waitChildren(stream, parent);
      const tool = eventsOf(stream, parent).filter((event) =>
        event.type.startsWith('session.tool.'),
      );
      expect(tool.map((event) => event.type)).toEqual([
        'session.tool.input.started',
        'session.tool.input.ended',
        'session.tool.called',
        'session.tool.progress',
        'session.tool.success',
      ]);
      const [started, ended, called, progress, success] = tool;
      expect(started!.data).toMatchObject({ name: 'subagent', id: expect.any(String) });
      expect(started!.data).not.toHaveProperty('input');
      expect(JSON.parse(ended!.data.text as string)).toEqual(input);
      expect(called!.data).toMatchObject({ input, executed: false, id: started!.data.id });
      expect(progress!.data.metadata).toEqual({ sessionID: child, status: 'running' });
      expect(success!.data.metadata).toEqual({
        sessionID: child,
        status: 'running',
        truncated: false,
      });
      expect(success!.data.content[0].text).toContain(`sessionID: ${child as string}`);
      expect(success!.data.content[0].text).toContain('<background-result kind="subagent">');
      // The child exists after `called` and before `progress`.
      const created = stream.events.findIndex(
        (event) => event.type === 'session.created' && event.data.sessionID === child,
      );
      expect(created).toBeGreaterThan(stream.events.indexOf(called!));
      expect(created).toBeLessThan(stream.events.indexOf(progress!));

      const part = (await messages(instance, parent))
        .flatMap((message) => message.content ?? [])
        .find((entry: any) => entry.type === 'tool' && entry.name === 'subagent');
      expect(part).toMatchObject({
        state: {
          status: 'completed',
          input,
          metadata: { sessionID: child, status: 'running', truncated: false },
        },
      });
    });

    it.each([{ size: 10_000 }, { size: 262_144 }])(
      "a prompt of $size characters reaches the child whole, behind OpenCode's one-line prefix, and the call keeps it whole in `called` and in the durable part; the arguments streamed in deltas still give no `input.delta`",
      async ({ size }) => {
        const { mock, instance, stream, parent } = await start();
        const text = `CHILDBIG${'x'.repeat(size - 8)}`;
        mock.script({
          kind: 'tools',
          when: fromParent,
          argChunk: size > 100_000 ? 20_000 : 1000,
          calls: [subagentCall(text)],
        });
        await prompt(instance, parent, { text: 'PARENT' });
        await asked(mock, 'CHILDBIG');
        await settle(instance);
        const [child] = await waitChildren(stream, parent);
        expect(lastUser(mock.turns().find(fromUser('CHILDBIG'))!)).toBe(`${CHILD_PREFIX}${text}`);
        const mine = eventsOf(stream, parent);
        expect(mine.some((event) => event.type === 'session.tool.input.delta')).toBe(false);
        expect(mine.find((event) => event.type === 'session.tool.called')!.data.input.prompt).toBe(
          text,
        );
        const part = (await messages(instance, parent))
          .flatMap((message) => message.content ?? [])
          .find((entry: any) => entry.type === 'tool' && entry.name === 'subagent');
        expect(part.state.input.prompt).toBe(text);
        const [first] = await messages(instance, child!);
        expect(first).toMatchObject({ type: 'user', text: `${CHILD_PREFIX}${text}` });
      },
      120_000,
    );

    it("a second call with the child's `sessionID` runs the same child again (no new session): its `busy` and `idle` times are those of the second run, `time.created` stays, the call's first `progress` already names the child, the second message of the child is the new prompt without the prefix, and the parent gets a second result", async () => {
      const { mock, instance, stream, parent } = await start();
      mock.script(
        { kind: 'tools', when: fromParent, calls: [subagentCall('FIRSTTASKX')] },
        { kind: 'text', when: fromUser('FIRSTTASKX'), text: 'First answer.' },
      );
      await prompt(instance, parent, { text: 'PARENT' });
      await eventually('the first result', () =>
        resultsOf(stream, parent).length > 0 ? true : undefined,
      );
      await settle(instance, 1200);
      const [child] = await waitChildren(stream, parent);
      const first = await record(instance, child!);
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser('AGAIN'), notAfterTool),
          calls: [subagentCall('SECONDTASKX', { sessionID: child })],
        },
        { kind: 'text', when: fromUser('SECONDTASKX'), text: 'Second answer.' },
      );
      const from = stream.mark();
      await prompt(instance, parent, { text: 'AGAIN' });
      await asked(mock, 'SECONDTASKX');
      await settle(instance, 1200);
      const second = await record(instance, child!);
      expect(childrenOf(stream, parent)).toEqual([child]);
      expect(second.time.created).toBe(first.time.created);
      expect(second.time.busy).toBeGreaterThan(first.time.idle);
      expect(second.time.idle).toBeGreaterThan(second.time.busy);
      expect([first.outcome, second.outcome]).toEqual(['succeeded', 'succeeded']);
      expect(second.agent).toBe('general');
      const tool = eventsOf(stream, parent, from).filter((event) =>
        event.type.startsWith('session.tool.'),
      );
      expect(tool.map((event) => event.type)).toEqual([
        'session.tool.input.started',
        'session.tool.input.ended',
        'session.tool.called',
        'session.tool.progress',
        'session.tool.success',
      ]);
      expect(tool[3]!.data.metadata).toEqual({ sessionID: child, status: 'running' });
      expect(tool[4]!.data.metadata).toEqual({
        sessionID: child,
        status: 'running',
        truncated: false,
      });
      expect(
        (await messages(instance, child!))
          .filter((message) => message.type === 'user')
          .map((message) => message.text),
      ).toEqual([`${CHILD_PREFIX}FIRSTTASKX`, 'SECONDTASKX']);
      expect(
        typesOf(stream, child!).filter((type) => type.startsWith('session.execution.')),
      ).toEqual([
        'session.execution.started',
        'session.execution.succeeded',
        'session.execution.started',
        'session.execution.succeeded',
      ]);
      expect(resultsOf(stream, parent).map((event) => event.data.item.payload.text)).toEqual([
        wrapper(child!, 'completed', 'First answer.'),
        wrapper(child!, 'completed', 'Second answer.'),
      ]);
    }, 120_000);

    it.each([
      { target: 'a working child', expected: undefined },
      { target: 'an unknown ID', expected: /^Subagent session not found: ses_doesnotexist$/ },
      {
        target: 'the parent itself',
        expected: /^Session ses_\w+ is not a child of the current session$/,
      },
      {
        target: 'another root session',
        expected: /^Session ses_\w+ is not a child of the current session$/,
      },
    ])(
      'a call with the `sessionID` of $target: only a child of the calling session is taken (a working one gets the prompt as a steered message), anything else fails the call and starts no session',
      async ({ target, expected }) => {
        const { mock, sandbox, instance, stream, parent } = await start();
        const other = (await createSession(instance, sandbox.work)).id as string;
        const release = gate();
        mock.script(
          { kind: 'tools', when: fromParent, calls: [subagentCall('CH1X')] },
          { kind: 'text', when: fromUser('CH1X'), text: 'First answer.', after: release.promise },
        );
        await prompt(instance, parent, { text: 'PARENT' });
        await asked(mock, 'CH1X');
        const [child] = await waitChildren(stream, parent);
        const id = {
          'a working child': child,
          'an unknown ID': 'ses_doesnotexist',
          'the parent itself': parent,
          'another root session': other,
        }[target];
        mock.script(
          {
            kind: 'tools',
            when: both(fromUser('AGAIN'), notAfterTool),
            calls: [subagentCall('SECONDX', { sessionID: id })],
          },
          { kind: 'text', when: fromUser('SECONDX'), text: 'Second answer.' },
        );
        const from = stream.mark();
        await prompt(instance, parent, { text: 'AGAIN' });
        const end = await callEnded(stream, parent, from, 'SECONDX');
        const inbox = (await instance.api('GET', `/api/session/${child!}/inbox`)).body
          .data as any[];
        if (expected === undefined) {
          expect(end.type).toBe('session.tool.success');
          expect(inbox.map((item) => [item.type, item.delivery, item.payload.text])).toEqual([
            ['user', 'steer', 'SECONDX'],
          ]);
        } else {
          expect(end.type).toBe('session.tool.failed');
          expect(end.data.error).toEqual({
            type: 'tool.execution',
            message: expect.stringMatching(expected),
          });
          expect(inbox).toEqual([]);
        }
        expect(childrenOf(stream, parent)).toEqual([child]);
        release.open();
        await settle(instance, 1200);
        expect(
          (await messages(instance, child!))
            .filter((message) => message.type === 'user')
            .map((message) => message.text),
        ).toEqual(
          expected === undefined ? [`${CHILD_PREFIX}CH1X`, 'SECONDX'] : [`${CHILD_PREFIX}CH1X`],
        );
      },
      120_000,
    );

    it.each([
      { agent: 'explore', error: undefined },
      { agent: 'nope', error: 'Unknown agent: nope' },
      { agent: 'build', error: 'Agent build cannot run as a subagent' },
      { agent: '', error: 'Unknown agent: ' },
    ])(
      'the agent "$agent": a subagent agent starts a child of that agent, an unknown or a primary agent fails the call (`tool.failed`) and starts no child',
      async ({ agent, error }) => {
        const { mock, instance, stream, parent } = await start();
        mock.script({
          kind: 'tools',
          when: fromParent,
          calls: [subagentCall('AGENTTASKX', { agent })],
        });
        await prompt(instance, parent, { text: 'PARENT' });
        const end = await callEnded(stream, parent);
        await settle(instance);
        const children = childrenOf(stream, parent);
        if (error === undefined) {
          expect(end.type).toBe('session.tool.success');
          expect(children).toHaveLength(1);
          expect((await record(instance, children[0]!)).agent).toBe(agent);
        } else {
          expect(end.type).toBe('session.tool.failed');
          expect(end.data.error).toEqual({ type: 'tool.execution', message: error });
          expect(children).toEqual([]);
          expect(mock.turns().some(fromUser('AGENTTASKX'))).toBe(false);
        }
      },
      60_000,
    );

    it.each([
      { name: 'a 10,000-character description', description: 'D'.repeat(10_000) },
      { name: 'an empty description', description: '' },
      { name: 'a description with a line break', description: 'one\ntwo' },
    ])(
      "the title of a child is the call's `description` as it is, with $name (also in the result's `description`)",
      async ({ description }) => {
        const { mock, instance, stream, parent } = await start();
        mock.script({
          kind: 'tools',
          when: fromParent,
          calls: [subagentCall('CH1X', { description })],
        });
        await prompt(instance, parent, { text: 'PARENT' });
        await eventually('the result', () =>
          resultsOf(stream, parent).length > 0 ? true : undefined,
        );
        await settle(instance);
        const [child] = await waitChildren(stream, parent);
        expect((await record(instance, child!)).title).toBe(description);
        expect(resultsOf(stream, parent)[0]!.data.item.payload).toMatchObject({
          text: expect.stringContaining(`state="completed" description="${description}">`),
          description,
        });
      },
      60_000,
    );

    it('a call without `description` fails (`Invalid arguments`, "description: Missing key") and starts no child', async () => {
      const { mock, instance, stream, parent } = await start();
      const call = subagentCall('CH1X');
      delete call.args.description;
      mock.script({ kind: 'tools', when: fromParent, calls: [call] });
      await prompt(instance, parent, { text: 'PARENT' });
      const end = await callEnded(stream, parent);
      expect(end.type).toBe('session.tool.failed');
      expect(end.data.error).toEqual({
        type: 'tool.execution',
        message: expect.stringContaining(
          'Invalid arguments for tool "subagent":\n- description: Missing key',
        ),
      });
      await settle(instance);
      expect(childrenOf(stream, parent)).toEqual([]);
    }, 60_000);
  });
});
