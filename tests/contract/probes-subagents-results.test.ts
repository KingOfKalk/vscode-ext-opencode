// Probes for the subagent work of v0.6.0 (#297, part of #17), part 2: the results children send to
// their parent (P3) and the messages to a child (P4); see `probes-subagents.test.ts`. The review
// probes of the parent's staged revert need a Git repository.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cleanUp, eventually, eventsOf, executionEnd, prompt, sleep, typesOf } from './harness';
import {
  afterTool,
  both,
  ERRORS,
  fromUser,
  notAfterTool,
  type Reply,
  subagentCall,
} from './mock-llm';
import {
  afterStart,
  asked,
  CHILD_PREFIX,
  childRequests,
  count,
  fromParent,
  gate,
  lastUser,
  LAG,
  messages,
  read,
  record,
  repo,
  requireGit,
  resultsOf,
  settle,
  startWorld,
  waitChildren,
  wrapper,
  write,
  lines,
} from './subagents';
import { TARGETS } from './versions';

afterEach(cleanUp);

beforeAll(requireGit);

describe.each(TARGETS)('OpenCode $version', ({ binary }) => {
  const start = (config: Record<string, unknown> = {}) => startWorld(binary, config);

  // ---------------------------------------------------------------------------------------------
  // P3: the results
  // ---------------------------------------------------------------------------------------------
  describe('P3 (SPEC-SUB-02, SPEC-SUB-04): the results', () => {
    it('a result is a `synthetic` item (`steer`) of the parent\'s inbox with `text`, `description` and `metadata {source: "subagent", childID, agent, state}`; the durable `synthetic` message keeps all of it, `metadata` too (`agent` is the agent\'s display name); it reaches the model as the last user message', async () => {
      const { mock, instance, stream, parent } = await start();
      mock.script(
        { kind: 'tools', when: fromParent, calls: [subagentCall('CH1X')] },
        { kind: 'text', when: fromUser('CH1X'), text: 'Child result.' },
      );
      await prompt(instance, parent, { text: 'PARENT' });
      await eventually('the result', () =>
        resultsOf(stream, parent).length > 0 ? true : undefined,
      );
      await settle(instance, 1200);
      const [child] = await waitChildren(stream, parent);
      const payload = {
        text: wrapper(child!, 'completed', 'Child result.'),
        description: 'Child task',
        metadata: { source: 'subagent', childID: child, agent: 'General', state: 'completed' },
      };
      const [result] = resultsOf(stream, parent);
      expect(result!.data.item).toEqual({ type: 'synthetic', payload, delivery: 'steer' });

      const synthetic = (await messages(instance, parent)).filter((m) => m.type === 'synthetic');
      expect(synthetic).toEqual([
        {
          id: expect.stringMatching(/^msg_/),
          type: 'synthetic',
          time: { created: expect.any(Number) },
          ...payload,
        },
      ]);
      // The delivery names the message the item became.
      expect(
        stream.events.some(
          (event) =>
            event.type === 'session.inbox.delivered' &&
            event.data.sessionID === parent &&
            event.data.inboxID === synthetic[0].id,
        ),
      ).toBe(true);
      const byId = await instance.api(
        'GET',
        `/api/session/${parent}/message/${synthetic[0].id as string}`,
      );
      expect(byId.body.data).toEqual(synthetic[0]);
      expect((await instance.api('GET', `/api/session/${parent}/inbox`)).body.data).toEqual([]);

      const request = mock
        .turns()
        .find((entry) => lastUser(entry).startsWith('<background-result'));
      expect(lastUser(request!)).toBe(payload.text);
      expect(request!.body.messages!.map((message) => message.role)).toEqual([
        'system',
        'user',
        'assistant',
        'tool',
        'assistant',
        'user',
      ]);
    }, 60_000);

    it.each([
      {
        name: 'completed',
        reply: { kind: 'text', text: 'Child result.' } as Reply,
        state: 'completed',
        body: 'Child result.',
        outcome: 'succeeded',
      },
      {
        name: 'failed: the provider refuses the key (401)',
        reply: ERRORS.unauthorized as Reply,
        state: 'error',
        body: 'Incorrect API key provided.',
        outcome: 'failed',
        error: { type: 'provider.auth', status: 401 },
      },
      {
        name: 'failed: the quota is used up (429)',
        reply: ERRORS.quota as Reply,
        state: 'error',
        body: 'You exceeded your current quota, please check your plan and billing details.',
        outcome: 'failed',
        error: { type: 'provider.quota', status: 429 },
      },
      {
        name: 'an empty answer',
        reply: { kind: 'text', text: '' } as Reply,
        state: 'completed',
        body: 'Subagent completed without a text response.',
        outcome: 'succeeded',
      },
      {
        name: 'reasoning only',
        reply: { kind: 'text', text: '', reasoning: 'thinking' } as Reply,
        state: 'completed',
        body: 'Subagent completed without a text response.',
        outcome: 'succeeded',
      },
      {
        name: '10 lines',
        reply: { kind: 'text', text: lines(10) } as Reply,
        state: 'completed',
        body: lines(10),
        outcome: 'succeeded',
      },
      {
        name: '10,000 lines',
        reply: { kind: 'text', text: lines(10_000) } as Reply,
        state: 'completed',
        body: lines(10_000),
        outcome: 'succeeded',
      },
      {
        name: '1,000,000 characters',
        reply: { kind: 'text', text: 'x'.repeat(1_000_000) } as Reply,
        state: 'completed',
        body: 'x'.repeat(1_000_000),
        outcome: 'succeeded',
      },
    ])(
      'the result of a child that ends $name: `state="$state"` in the wrapper and in `metadata`, the text is the answer or the error message, kept whole up to 1,000,000 characters in the inbox item and the durable message; the record says `$outcome`',
      async ({ reply, state, body, outcome, error }) => {
        const { mock, instance, stream, parent } = await start();
        mock.script(
          { kind: 'tools', when: fromParent, calls: [subagentCall('CH1X')] },
          {
            ...reply,
            when: fromUser('CH1X'),
          },
        );
        await prompt(instance, parent, { text: 'PARENT' });
        await eventually(
          'the result',
          () => (resultsOf(stream, parent).length > 0 ? true : undefined),
          40_000,
        );
        await settle(instance, 1200);
        const [child] = await waitChildren(stream, parent);
        const [result] = resultsOf(stream, parent);
        expect(result!.data.item.payload).toEqual({
          text: wrapper(child!, state, body),
          description: 'Child task',
          metadata: { source: 'subagent', childID: child, agent: 'General', state },
        });
        const synthetic = (await messages(instance, parent)).filter((m) => m.type === 'synthetic');
        expect(synthetic).toHaveLength(1);
        expect(synthetic[0].text).toBe(result!.data.item.payload.text);
        expect(synthetic[0].metadata.state).toBe(state);
        expect((await record(instance, child!)).outcome).toBe(outcome);
        const end = eventsOf(stream, child!).find((event) =>
          /^session\.execution\.(succeeded|failed)$/.test(event.type),
        );
        expect(end!.type).toBe(
          outcome === 'failed' ? 'session.execution.failed' : 'session.execution.succeeded',
        );
        if (error) expect(end!.data.error).toMatchObject(error);
      },
      120_000,
    );

    it('a child that is stopped sends `state="cancelled"` with the text "Subagent cancelled"; its record says `interrupted`', async () => {
      const { mock, instance, stream, parent } = await start();
      mock.script(
        { kind: 'tools', when: fromParent, calls: [subagentCall('CH1X')] },
        { kind: 'hang', when: fromUser('CH1X') },
      );
      await prompt(instance, parent, { text: 'PARENT' });
      await asked(mock, 'CH1X');
      const [child] = await waitChildren(stream, parent);
      await instance.api('POST', `/api/session/${child!}/interrupt`);
      await eventually('the result', () =>
        resultsOf(stream, parent).length > 0 ? true : undefined,
      );
      await settle(instance, 1200);
      expect(resultsOf(stream, parent)[0]!.data.item.payload).toEqual({
        text: wrapper(child!, 'cancelled', 'Subagent cancelled'),
        description: 'Child task',
        metadata: { source: 'subagent', childID: child, agent: 'General', state: 'cancelled' },
      });
      expect((await record(instance, child!)).outcome).toBe('interrupted');
    }, 60_000);

    it('the wrapper is plain text: a `description` with quotes, angle brackets and a line break goes into the attribute as it is, and a result that contains the closing tag stays as it is (the wrapper cannot be parsed back reliably; the match is by `metadata.childID`)', async () => {
      const { mock, instance, stream, parent } = await start();
      const description = 'He said "hi" <b> & more\nline two';
      const answer = 'Before </background-result> after <background-result kind="subagent">';
      mock.script(
        { kind: 'tools', when: fromParent, calls: [subagentCall('CH1X', { description })] },
        { kind: 'text', when: fromUser('CH1X'), text: answer },
      );
      await prompt(instance, parent, { text: 'PARENT' });
      await eventually('the result', () =>
        resultsOf(stream, parent).length > 0 ? true : undefined,
      );
      await settle(instance);
      const [child] = await waitChildren(stream, parent);
      expect((await record(instance, child!)).title).toBe(description);
      expect(resultsOf(stream, parent)[0]!.data.item.payload).toEqual({
        text: wrapper(child!, 'completed', answer, description),
        description,
        metadata: { source: 'subagent', childID: child, agent: 'General', state: 'completed' },
      });
    }, 60_000);

    it('5 children that end at once: every result reaches the inbox and is delivered once, as 5 `synthetic` messages; the parent runs from one turn (the results join the running turn at its next step) up to one turn each, never more than 5', async () => {
      const { mock, instance, stream, parent } = await start();
      const release = gate();
      mock.script({
        kind: 'tools',
        when: fromParent,
        calls: Array.from({ length: 5 }, (_, index) => subagentCall(`E${String(index)}Z`)),
      });
      for (let index = 0; index < 5; index += 1) {
        mock.script({
          kind: 'text',
          when: fromUser(`E${String(index)}Z`),
          text: `done ${String(index)}`,
          after: release.promise,
        });
      }
      await prompt(instance, parent, { text: 'PARENT' });
      await eventually('five children asked', () =>
        childRequests(mock).length === 5 ? true : undefined,
      );
      await executionEnd(stream, parent);
      const from = stream.mark();
      release.open();
      await eventually('five results', () =>
        resultsOf(stream, parent, from).length === 5 ? true : undefined,
      );
      await settle(instance);
      const mine = typesOf(stream, parent, from);
      expect(count(mine, 'session.inbox.enqueued')).toBe(5);
      expect(count(mine, 'session.inbox.delivered')).toBe(5);
      expect(count(mine, 'session.execution.started')).toBeGreaterThanOrEqual(1);
      expect(count(mine, 'session.execution.started')).toBeLessThanOrEqual(5);
      expect(count(mine, 'session.execution.succeeded')).toBe(
        count(mine, 'session.execution.started'),
      );
      const synthetic = (await messages(instance, parent)).filter((m) => m.type === 'synthetic');
      expect(
        synthetic.map((message) => (message.text as string).split('\n')[1]).toSorted(),
      ).toEqual(['done 0', 'done 1', 'done 2', 'done 3', 'done 4']);
      expect(new Set(synthetic.map((message) => message.metadata.childID)).size).toBe(5);
    }, 120_000);

    it('a result that arrives while the parent works is steered into that turn: it is enqueued during the turn, delivered at the next step boundary of the same execution (no second execution) and is the last user message of the next model request', async () => {
      const { mock, sandbox, instance, stream, parent } = await start();
      const release = gate();
      const started = join(sandbox.root, 'started.flag');
      const go = join(sandbox.root, 'go.flag');
      mock.script(
        { kind: 'tools', when: fromParent, calls: [subagentCall('WORKX')] },
        { kind: 'text', when: fromUser('WORKX'), text: 'Child result.', after: release.promise },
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
      await prompt(instance, parent, { text: 'PARENT' });
      await eventually('the parent works in its shell', () =>
        existsSync(started) ? true : undefined,
      );
      // The mark is an event of the turn (the shell call), not a position after an API call.
      const shell = await eventually('the shell call', () =>
        eventsOf(stream, parent, from).find(
          (event) =>
            event.type === 'session.tool.called' &&
            String(event.data.input?.command ?? '').includes(started),
        ),
      );
      const mark = stream.events.indexOf(shell);
      release.open();
      await eventually('the result', () =>
        resultsOf(stream, parent, mark).length > 0 ? true : undefined,
      );
      await sleep(LAG + 1000);
      // Still working: the result waits in the inbox for the next step.
      const inbox = (await instance.api('GET', `/api/session/${parent}/inbox`)).body.data as any[];
      expect(inbox.map((item) => [item.type, item.delivery])).toEqual([['synthetic', 'steer']]);
      expect(typesOf(stream, parent, mark)).not.toContain('session.inbox.delivered');
      writeFileSync(go, '');
      await executionEnd(stream, parent, { from });
      await settle(instance);
      const all = typesOf(stream, parent, from);
      expect(count(all, 'session.execution.started')).toBe(1);
      expect(count(all, 'session.inbox.delivered')).toBe(2);
      const request = mock
        .turns()
        .find((entry) => lastUser(entry).startsWith('<background-result'));
      expect(request!.body.messages!.map((message) => message.role).slice(-3)).toEqual([
        'assistant',
        'tool',
        'user',
      ]);
      expect((await messages(instance, parent)).map((message) => message.type)).toEqual([
        'user',
        'assistant',
        'assistant',
        'synthetic',
        'assistant',
        'idle',
      ]);
    }, 120_000);

    it('a result that arrives while the parent has a staged revert waits in the inbox (`probes-review` "P8 (SPEC-CHG-07)" lets it run with `DELETE …/revert`); committing the revert drops it: the inbox is empty, no turn starts, and the parent never gets the result', async () => {
      const { mock, sandbox, instance, stream, parent } = await start();
      repo(sandbox.work, { 'a.ts': 'base\n' });
      const release = gate();
      mock.script(
        {
          kind: 'tools',
          when: fromParent,
          calls: [write('a.ts', 'parent\n'), subagentCall('CH1X')],
        },
        { kind: 'text', when: fromUser('CH1X'), text: 'Child result.', after: release.promise },
      );
      const from = stream.mark();
      const user = (await prompt(instance, parent, { text: 'PARENT' })).id as string;
      await executionEnd(stream, parent, { from });
      await instance.api('POST', `/api/experimental/session/${parent}/wait`);
      const staged = await instance.api('POST', `/api/session/${parent}/revert/stage`, {
        messageID: user,
        files: true,
      });
      expect(staged.status).toBe(200);
      const mark = stream.mark();
      release.open();
      const result = await eventually('the result', () => resultsOf(stream, parent, mark)[0]);
      await sleep(LAG + 1500);
      const held = (await instance.api('GET', `/api/session/${parent}/inbox`)).body.data as any[];
      expect(held.map((item) => [item.type, item.delivery])).toEqual([['synthetic', 'steer']]);
      expect(await instance.api('POST', `/api/session/${parent}/revert/commit`)).toMatchObject({
        status: 204,
      });
      await sleep(LAG + 2500);
      expect(typesOf(stream, parent, stream.events.indexOf(result))).not.toContain(
        'session.execution.started',
      );
      expect((await instance.api('GET', `/api/session/${parent}/inbox`)).body.data).toEqual([]);
      expect(
        (await messages(instance, parent)).filter((message) => message.type === 'synthetic'),
      ).toEqual([]);
      expect(read(join(sandbox.work, 'a.ts'))).toBe('base\n');
    }, 120_000);
  });

  // ---------------------------------------------------------------------------------------------
  // P4: messages to a child
  // ---------------------------------------------------------------------------------------------

  describe('P4 (SPEC-SUB-06, FR-SUB-07.4): messages to a child', () => {
    it("a prompt to an idle child is accepted (200, a `user` inbox item, `steer`) and runs with the child's own agent and the default model; the follow-up is a plain `user` message (the first one has OpenCode's prefix); the parent gets a result and a turn of its own for it", async () => {
      const { mock, instance, stream, parent } = await start();
      mock.script(
        { kind: 'tools', when: fromParent, calls: [subagentCall('CH1X', { agent: 'explore' })] },
        { kind: 'text', when: fromUser('CH1X'), text: 'First answer.' },
        { kind: 'text', when: fromUser('FOLLOWX'), text: 'Follow answer.' },
      );
      await prompt(instance, parent, { text: 'PARENT' });
      await eventually('the first result', () =>
        resultsOf(stream, parent).length > 0 ? true : undefined,
      );
      await settle(instance, 1200);
      const [child] = await waitChildren(stream, parent);
      const before = await record(instance, child!);
      const from = stream.mark();
      const sent = await instance.api('POST', `/api/session/${child!}/prompt`, { text: 'FOLLOWX' });
      expect(sent.status).toBe(200);
      expect(sent.body.data).toEqual({
        id: expect.stringMatching(/^msg_/),
        sessionID: child,
        time: { created: expect.any(Number) },
        type: 'user',
        payload: { text: 'FOLLOWX' },
        delivery: 'steer',
      });
      await asked(mock, 'FOLLOWX');
      await eventually('the second result', () =>
        resultsOf(stream, parent, from).length > 0 ? true : undefined,
      );
      await settle(instance, 1200);
      const after = await record(instance, child!);
      expect(after.agent).toBe('explore');
      expect(after.time.busy).toBeGreaterThan(before.time.idle);
      const request = mock.turns().find(fromUser('FOLLOWX'))!;
      expect(request.body.model).toBe('mock-model');
      expect(request.body.messages!.map((message) => message.role)).toEqual([
        'system',
        'user',
        'assistant',
        'user',
      ]);
      const users = (await messages(instance, child!)).filter((m) => m.type === 'user');
      expect(users.map((message) => [Object.keys(message).toSorted(), message.text])).toEqual([
        [['id', 'text', 'time', 'type'], `${CHILD_PREFIX}CH1X`],
        [['id', 'text', 'time', 'type'], 'FOLLOWX'],
      ]);
      // The parent: its own turn for the result of the second round.
      const mine = typesOf(stream, parent, from);
      expect(mine).toEqual([
        'session.inbox.enqueued',
        'session.execution.started',
        'session.inbox.delivered',
        ...mine.slice(3),
      ]);
      expect(count(mine, 'session.execution.succeeded')).toBe(1);
      expect(resultsOf(stream, parent, from).map((event) => event.data.item.payload.text)).toEqual([
        wrapper(child!, 'completed', 'Follow answer.'),
      ]);
    }, 120_000);

    it.each([
      { delivery: undefined, sentAs: 'steer' },
      { delivery: 'steer', sentAs: 'steer' },
      { delivery: 'queue', sentAs: 'queue' },
    ])(
      'a prompt to a working child (delivery $delivery) is accepted, never refused (200, `$sentAs`): `steer` joins the running turn at its next step, `queue` waits for the end of that turn but runs in the same execution; the parent gets one result, with the last answer',
      async ({ delivery, sentAs }) => {
        const { mock, instance, stream, parent } = await start();
        const release = gate();
        mock.script(
          { kind: 'tools', when: fromParent, calls: [subagentCall('CH1X')] },
          {
            kind: 'tools',
            when: both(fromUser('CH1X'), notAfterTool),
            calls: [{ name: 'shell', args: { command: 'echo hi' } }],
            after: release.promise,
          },
          { kind: 'text', when: both(fromUser('CH1X'), afterTool), text: 'First answer.' },
          { kind: 'text', when: fromUser('FOLLOWX'), text: 'Follow answer.' },
        );
        await prompt(instance, parent, { text: 'PARENT' });
        await asked(mock, 'CH1X');
        const [child] = await waitChildren(stream, parent);
        const from = await afterStart(stream, child!);
        const sent = await instance.api('POST', `/api/session/${child!}/prompt`, {
          text: 'FOLLOWX',
          ...(delivery ? { delivery } : {}),
        });
        expect(sent.status).toBe(200);
        expect(sent.body.data).toMatchObject({ type: 'user', delivery: sentAs });
        await sleep(LAG + 500);
        const inbox = (await instance.api('GET', `/api/session/${child!}/inbox`)).body
          .data as any[];
        expect(inbox.map((item) => [item.type, item.delivery, item.payload.text])).toEqual([
          ['user', sentAs, 'FOLLOWX'],
        ]);
        release.open();
        await eventually('the result', () =>
          resultsOf(stream, parent).length > 0 ? true : undefined,
        );
        await settle(instance, 1200);
        const mine = typesOf(stream, child!, from).filter((type) => type.startsWith('session.'));
        expect(count(mine, 'session.execution.started')).toBe(0);
        expect(count(mine, 'session.execution.succeeded')).toBe(1);
        const requests = childRequests(mock).map((request) =>
          request.body.messages!.map((message) => `${message.role}`).join(','),
        );
        expect(requests).toEqual(
          sentAs === 'steer'
            ? ['system,user', 'system,user,assistant,tool,user']
            : [
                'system,user',
                'system,user,assistant,tool',
                'system,user,assistant,tool,assistant,user',
              ],
        );
        expect(resultsOf(stream, parent).map((event) => event.data.item.payload.text)).toEqual([
          wrapper(child!, 'completed', 'Follow answer.'),
        ]);
        expect(
          (await messages(instance, child!))
            .filter((message) => message.type === 'user')
            .map((message) => message.text),
        ).toEqual([`${CHILD_PREFIX}CH1X`, 'FOLLOWX']);
      },
      120_000,
    );
  });
});
