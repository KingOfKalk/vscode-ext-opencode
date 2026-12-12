// Probes for the subagent work of v0.6.0 (#297, part of #17), part 3: requests across depth (P5),
// cancel and delete (P6), usage (P7) and jobs (P9); see `probes-subagents.test.ts`. Depth 2 and more
// needs `experimental.subagent_depth` and a `subagent` rule (`deepConfig`).
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanUp,
  createSession,
  eventually,
  eventsOf,
  type EventStream,
  executionEnd,
  prepare,
  prompt,
  sleep,
  startOpencode,
  typesOf,
} from './harness';
import { afterTool, both, fromUser, notAfterTool, type Reply, subagentCall } from './mock-llm';
import {
  asked,
  childRequests,
  childrenOf,
  chain,
  deepConfig,
  descendantsOf,
  activity,
  fromParent,
  gate,
  lastUser,
  LAG,
  messages,
  question,
  record,
  repo,
  resultsOf,
  rule,
  settle,
  startWorld,
  waitChildren,
  waitStarted,
  wrapper,
} from './subagents';
import { TARGETS } from './versions';

afterEach(cleanUp);

describe.each(TARGETS)('OpenCode $version', ({ binary }) => {
  const start = (config: Record<string, unknown> = {}) => startWorld(binary, config);

  // ---------------------------------------------------------------------------------------------
  // P5: requests across depth
  // ---------------------------------------------------------------------------------------------
  describe('P5 (SPEC-SUB-03, SPEC-PERM-08, OS-1): requests across depth', () => {
    it("a grandchild's permission request names the grandchild (`sessionID`) and its call; it is listed in `GET /api/permission/request` and in the grandchild's own list only, `GET` and `reply` work on the grandchild's route and are 404 (`PermissionNotFoundError`) on its parent's and on the root's; the answer on the right route lets the grandchild go on", async () => {
      const { mock, instance, stream, parent } = await start(
        deepConfig(2, [rule('shell', '*', 'ask')]),
      );
      chain(mock, [
        {
          kind: 'tools',
          when: both(fromUser('LVL2X'), notAfterTool),
          calls: [{ name: 'shell', args: { command: 'echo gc' } }],
        },
        { kind: 'text', when: both(fromUser('LVL2X'), afterTool), text: 'Grandchild done.' },
      ]);
      await prompt(instance, parent, { text: 'PARENT' });
      const request = (
        await stream.waitFor('permission.asked', (e) => e.type === 'permission.asked')
      ).data;
      const [child, grand] = descendantsOf(stream, parent);
      expect(request).toMatchObject({
        sessionID: grand,
        resources: ['echo gc'],
        source: { type: 'tool', messageID: expect.stringMatching(/^msg_/) },
      });
      const route = (id: string) => `/api/session/${id}/permission/${request.id as string}`;
      const listed = (await instance.api('GET', '/api/permission/request')).body.data as any[];
      expect(listed.map((entry) => entry.sessionID)).toEqual([grand]);
      for (const [id, found] of [
        [grand, 1],
        [child, 0],
        [parent, 0],
      ] as const) {
        const own = await instance.api('GET', `/api/session/${id!}/permission`);
        expect(own.body.data).toHaveLength(found);
      }
      expect((await instance.api('GET', route(grand!))).status).toBe(200);
      expect((await instance.api('GET', route(child!))).status).toBe(404);
      expect((await instance.api('GET', route(parent))).status).toBe(404);
      for (const wrong of [child!, parent]) {
        expect(await instance.api('POST', `${route(wrong)}/reply`, { decision: 'once' })).toEqual({
          status: 404,
          body: {
            _tag: 'PermissionNotFoundError',
            requestID: request.id,
            message: `Permission request not found: ${request.id as string}`,
          },
        });
      }
      const from = stream.mark();
      expect(
        (await instance.api('POST', `${route(grand!)}/reply`, { decision: 'once' })).status,
      ).toBe(204);
      expect(
        (
          await stream.waitFor('permission.replied', (e) => e.type === 'permission.replied', {
            from,
          })
        ).data,
      ).toEqual({ sessionID: grand, requestID: request.id, reply: 'once' });
      expect((await executionEnd(stream, grand!, { from })).type).toBe(
        'session.execution.succeeded',
      );
    }, 120_000);

    it('`always` from a grandchild is a saved rule of the project (`GET /api/permission/saved`, `echo *`), not a session rule: no `session.permissions` event, no `permissions` on any session of the tree', async () => {
      const { mock, instance, stream, parent } = await start(
        deepConfig(2, [rule('shell', '*', 'ask')]),
      );
      chain(mock, [
        {
          kind: 'tools',
          when: both(fromUser('LVL2X'), notAfterTool),
          calls: [{ name: 'shell', args: { command: 'echo gc' } }],
        },
        { kind: 'text', when: both(fromUser('LVL2X'), afterTool), text: 'Grandchild done.' },
      ]);
      await prompt(instance, parent, { text: 'PARENT' });
      const request = (
        await stream.waitFor('permission.asked', (e) => e.type === 'permission.asked')
      ).data;
      const [child, grand] = descendantsOf(stream, parent);
      const reply = await instance.api(
        'POST',
        `/api/session/${grand!}/permission/${request.id as string}/reply`,
        { decision: 'always' },
      );
      expect(reply.status).toBe(204);
      await settle(instance);
      expect((await instance.api('GET', '/api/permission/saved')).body.data).toEqual([
        expect.objectContaining({ action: 'shell', resource: 'echo *' }),
      ]);
      expect(stream.events.some((event) => event.type === 'session.permissions')).toBe(false);
      for (const id of [parent, child!, grand!]) {
        expect((await record(instance, id)).permissions ?? null).toBeNull();
      }
    }, 120_000);

    it('the session rules of the root (`permissions` at creation) are copied into every child and grandchild at creation, and the grandchild asks by them', async () => {
      const { mock, sandbox, instance, stream } = await start(deepConfig(2));
      const rules = [rule('shell', '*', 'ask')];
      const root = (await createSession(instance, sandbox.work, { permissions: rules }))
        .id as string;
      chain(mock, [
        {
          kind: 'tools',
          when: both(fromUser('LVL2X'), notAfterTool),
          calls: [{ name: 'shell', args: { command: 'echo gc' } }],
        },
      ]);
      await prompt(instance, root, { text: 'PARENT' });
      const request = (
        await stream.waitFor('permission.asked', (e) => e.type === 'permission.asked')
      ).data;
      const [child, grand] = descendantsOf(stream, root);
      expect(request.sessionID).toBe(grand);
      for (const id of [root, child!, grand!]) {
        expect((await record(instance, id)).permissions).toEqual(rules);
      }
      await instance.api('POST', `/api/session/${root}/interrupt`);
    }, 120_000);

    it("a grandchild's question is a form of the grandchild (`GET /api/form` lists it): the reply works on the grandchild's route only (the child's and the root's are 404), and the grandchild goes on", async () => {
      const { mock, instance, stream, parent } = await start(deepConfig(2));
      chain(mock, [
        { kind: 'tools', when: both(fromUser('LVL2X'), notAfterTool), calls: [question] },
        { kind: 'text', when: both(fromUser('LVL2X'), afterTool), text: 'Grandchild done.' },
      ]);
      await prompt(instance, parent, { text: 'PARENT' });
      const form = (await stream.waitFor('form.created', (e) => e.type === 'form.created')).data
        .form;
      const [child, grand] = descendantsOf(stream, parent);
      expect(form.sessionID).toBe(grand);
      expect(
        ((await instance.api('GET', '/api/form')).body.data as any[]).map(
          (entry) => entry.sessionID,
        ),
      ).toEqual([grand]);
      const route = (id: string) => `/api/session/${id}/form/${form.id as string}/reply`;
      for (const wrong of [child!, parent]) {
        expect((await instance.api('POST', route(wrong), { answer: { q0: 'A' } })).status).toBe(
          404,
        );
      }
      const from = stream.mark();
      expect((await instance.api('POST', route(grand!), { answer: { q0: 'A' } })).status).toBe(204);
      expect((await executionEnd(stream, grand!, { from })).type).toBe(
        'session.execution.succeeded',
      );
      expect(
        stream.events.filter((event) => event.type.startsWith('form.')).map((event) => event.type),
      ).toEqual(['form.created', 'form.replied']);
    }, 120_000);

    it("OS-1 at depth 2: a grandchild copies the metadata its parent has at that moment (the child's own copy), not the root's", async () => {
      const { mock, sandbox, instance, stream } = await start(deepConfig(2));
      const root = (
        await createSession(instance, sandbox.work, {
          metadata: { vscodeExt: { reviewMode: 'perTask', n: 'A' } },
        })
      ).id as string;
      const release = gate();
      mock.script(
        { kind: 'tools', when: fromParent, calls: [subagentCall('LVL1X')] },
        {
          kind: 'tools',
          when: both(fromUser('LVL1X'), notAfterTool),
          calls: [subagentCall('LVL2X')],
          after: release.promise,
        },
      );
      await prompt(instance, root, { text: 'PARENT' });
      const child = await eventually('the child', () => childrenOf(stream, root)[0]);
      const meta = async (id: string) => (await record(instance, id)).metadata;
      expect(await meta(child)).toEqual({ vscodeExt: { reviewMode: 'perTask', n: 'A' } });
      await instance.api('PATCH', `/api/session/${root}`, {
        metadata: { vscodeExt: { reviewMode: 'perChange', n: 'B' } },
      });
      await instance.api('PATCH', `/api/session/${child}`, {
        metadata: { vscodeExt: { reviewMode: 'perTask', n: 'C' } },
      });
      release.open();
      const grand = await eventually('the grandchild', () => childrenOf(stream, child)[0]);
      await settle(instance);
      expect(await meta(grand)).toEqual({ vscodeExt: { reviewMode: 'perTask', n: 'C' } });
      expect(await meta(child)).toEqual({ vscodeExt: { reviewMode: 'perTask', n: 'C' } });
      expect(await meta(root)).toEqual({ vscodeExt: { reviewMode: 'perChange', n: 'B' } });
    }, 120_000);
  });
  // ---------------------------------------------------------------------------------------------
  // P6: cancel and delete
  // ---------------------------------------------------------------------------------------------

  describe('P6 (SPEC-SUB-05, FR-CHAT-21): cancel and delete', () => {
    /**
     * root -> L1 -> L2; L2 hangs; L1 hangs in its second step when `holdL1`, else it finishes and
     * the root runs a turn for its result. Returns once the stream has the start of L1 and L2, the
     * end of the root's turn and, without `holdL1`, the end of L1 and of the root's result turn.
     */
    async function tree(holdL1: boolean) {
      const world = await start(deepConfig(2));
      world.mock.script(
        { kind: 'tools', when: fromParent, calls: [subagentCall('LVL1X')] },
        {
          kind: 'tools',
          when: both(fromUser('LVL1X'), notAfterTool),
          calls: [subagentCall('LVL2X')],
        },
        ...(holdL1 ? [{ kind: 'hang', when: both(fromUser('LVL1X'), afterTool) } as Reply] : []),
        { kind: 'hang', when: fromUser('LVL2X') },
      );
      await prompt(world.instance, world.parent, { text: 'PARENT' });
      await asked(world.mock, 'LVL2X');
      await sleep(LAG + 500);
      const { stream, parent } = world;
      const [child] = await waitChildren(stream, parent);
      const [grand] = await waitChildren(stream, child!);
      await waitStarted(stream, [child!, grand!]);
      await executionEnd(stream, parent);
      if (!holdL1) {
        await executionEnd(stream, child!);
        // The turn that takes the result: a new execution of the root, or (if the result came
        // while its first one still ran) that one, so the anchor is the delivery, not the enqueue.
        const result = await eventually('the result', () => resultsOf(stream, parent)[0]);
        const delivered = await stream.waitFor(
          'the root takes the result',
          (event) => event.type === 'session.inbox.delivered' && event.data?.sessionID === parent,
          { from: stream.events.indexOf(result) },
        );
        await executionEnd(stream, parent, { from: stream.events.indexOf(delivered) });
      }
      return { ...world, child: child!, grand: grand! };
    }
    const kinds = (stream: EventStream, id: string, from: number) =>
      typesOf(stream, id, from).filter((type) => /execution|inbox/.test(type));

    it('an interrupt of a child does not reach its own child: the busy child stops (`interrupted: true`, outcome `interrupted`), its child works on; the root gets the cancelled result and a turn. An interrupt of an idle child changes nothing (`interrupted: false`)', async () => {
      for (const holdL1 of [true, false]) {
        const { instance, stream, parent, child, grand } = await tree(holdL1);
        const ids = { root: parent, child, grand };
        expect(await activity(instance, ids)).toEqual({
          root: 'idle',
          child: holdL1 ? 'running' : 'idle',
          grand: 'running',
        });
        const from = stream.mark();
        const result = await instance.api('POST', `/api/session/${child}/interrupt`);
        expect(result).toEqual({ status: 200, body: { interrupted: holdL1 } });
        await sleep(LAG + 2000);
        expect(await activity(instance, ids)).toEqual({
          root: 'idle',
          child: 'idle',
          grand: 'running',
        });
        expect(kinds(stream, grand, from)).toEqual([]);
        if (holdL1) {
          expect((await record(instance, child)).outcome).toBe('interrupted');
          expect(kinds(stream, child, from)).toEqual(['session.execution.interrupted']);
          expect(kinds(stream, parent, from)).toEqual([
            'session.inbox.enqueued',
            'session.execution.started',
            'session.inbox.delivered',
            'session.execution.succeeded',
          ]);
          expect(resultsOf(stream, parent, from)[0]!.data.item.payload.metadata.state).toBe(
            'cancelled',
          );
        } else {
          expect(kinds(stream, child, from)).toEqual([]);
          expect(kinds(stream, parent, from)).toEqual([]);
        }
        await cleanUp();
      }
    }, 180_000);

    it('#334 (review 1 of #323, N5): `DELETE` of a child whose running step wrote a file: the cut step comes as `session.step.failed` with that file before `session.deleted` (the task results take a delete to come after the events of its last step)', async () => {
      const { mock, sandbox } = await prepare();
      repo(sandbox.work, { 'a.txt': 'a\n' });
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      const parent = (await createSession(instance, sandbox.work)).id as string;
      const started = join(sandbox.root, 'started.flag');
      const go = join(sandbox.root, 'go.flag');
      mock.script(
        { kind: 'tools', when: fromParent, calls: [subagentCall('CH5X')] },
        {
          kind: 'tools',
          when: both(fromUser('CH5X'), notAfterTool),
          calls: [
            {
              name: 'shell',
              args: {
                command: `echo child > child.txt && touch ${started} && while [ ! -f ${go} ]; do sleep 0.1; done`,
              },
            },
          ],
        },
        { kind: 'text', when: both(fromUser('CH5X'), afterTool), text: 'Child done.' },
      );
      await prompt(instance, parent, { text: 'PARENT' });
      await eventually('the child works in its shell', () =>
        existsSync(started) ? true : undefined,
      );
      const [child] = await waitChildren(stream, parent);
      const from = stream.mark();
      expect((await instance.api('DELETE', `/api/session/${child!}`)).status).toBe(204);
      await eventually('the child is deleted', () =>
        eventsOf(stream, child!, from).some((event) => event.type === 'session.deleted')
          ? true
          : undefined,
      );
      await sleep(LAG + 1000);
      writeFileSync(go, '');
      const events = eventsOf(stream, child!, from).filter((event) =>
        /^session\.(step\.(ended|failed)|deleted)$/.test(event.type),
      );
      expect(events.map((event) => event.type)).toEqual(['session.step.failed', 'session.deleted']);
      expect(events[0]?.data.files).toEqual(['child.txt']);
    }, 120_000);

    it("an interrupt of the root does not reach its subagents either: a busy root stops (`interrupted: true`), an idle one answers `interrupted: false`; the children work on. The cascade is the extension's (SPEC-SUB-05)", async () => {
      // A busy root with 0, 1 and 3 working children, each in the middle of its step. No very large
      // case: each child is its own session, and 3 already take the per-child path.
      for (const n of [0, 1, 3]) {
        const { mock, instance, stream, parent } = await start();
        const markers = Array.from({ length: n }, (_, index) => `CH${String(index + 1)}X`);
        mock.script(
          n === 0
            ? { kind: 'hang', when: fromParent }
            : {
                kind: 'tools',
                when: fromParent,
                calls: markers.map((marker) => subagentCall(marker)),
              },
          ...markers.map((marker): Reply => ({ kind: 'hang', when: fromUser(marker) })),
          { kind: 'hang', when: both(fromUser('PARENT'), afterTool) },
        );
        await prompt(instance, parent, { text: 'PARENT' });
        await eventually(`the root and its ${String(n)} children asked`, () =>
          childRequests(mock).length === n &&
          mock
            .turns()
            .some(
              (request) =>
                lastUser(request) === 'PARENT' &&
                (n === 0 || request.body.messages!.at(-1)!.role === 'tool'),
            )
            ? true
            : undefined,
        );
        const children = n === 0 ? [] : await waitChildren(stream, parent, n);
        const label = `busy root, n=${String(n)}`;
        expect(children, label).toHaveLength(n);
        // The mock can have the requests before the stream has every start (#349).
        await waitStarted(stream, [parent, ...children]);
        const from = stream.mark();
        expect(await instance.api('POST', `/api/session/${parent}/interrupt`), label).toEqual({
          status: 200,
          body: { interrupted: true },
        });
        await sleep(LAG + 2000);
        const ids = Object.fromEntries(children.map((id, index) => [`child${String(index)}`, id]));
        expect(await activity(instance, { root: parent, ...ids }), label).toEqual({
          root: 'idle',
          ...Object.fromEntries(Object.keys(ids).map((name) => [name, 'running'])),
        });
        expect(kinds(stream, parent, from), `${label}, root`).toEqual([
          'session.execution.interrupted',
        ]);
        for (const child of children) {
          expect(kinds(stream, child, from), `${label}, child ${child}`).toEqual([]);
        }
        await cleanUp();
      }
      // An idle root; its child works (in the middle of its second step) or has finished, its
      // grandchild works.
      for (const holdL1 of [true, false]) {
        // `tree` returns once the root's turns, and a finished child's end, are in the stream.
        const { instance, stream, parent, child, grand } = await tree(holdL1);
        const label = `idle root, ${holdL1 ? 'working' : 'finished'} child`;
        const from = stream.mark();
        expect(await instance.api('POST', `/api/session/${parent}/interrupt`), label).toEqual({
          status: 200,
          body: { interrupted: false },
        });
        await sleep(LAG + 1500);
        expect(await activity(instance, { root: parent, child, grand }), label).toEqual({
          root: 'idle',
          child: holdL1 ? 'running' : 'idle',
          grand: 'running',
        });
        expect(kinds(stream, parent, from), `${label}, root`).toEqual([]);
        expect(kinds(stream, child, from), `${label}, child`).toEqual([]);
        expect(kinds(stream, grand, from), `${label}, grandchild`).toEqual([]);
        await cleanUp();
      }
    }, 180_000);

    it("an interrupt of a grandchild sends its cancelled result to its parent's inbox (the child, still working, keeps it); the child and the root are not touched", async () => {
      const { instance, stream, parent, child, grand } = await tree(true);
      const from = stream.mark();
      await instance.api('POST', `/api/session/${grand}/interrupt`);
      await sleep(LAG + 2000);
      expect(await activity(instance, { root: parent, child, grand })).toEqual({
        root: 'idle',
        child: 'running',
        grand: 'idle',
      });
      expect(kinds(stream, grand, from)).toEqual(['session.execution.interrupted']);
      expect(kinds(stream, parent, from)).toEqual([]);
      expect(kinds(stream, child, from)).toEqual(['session.inbox.enqueued']);
      expect(resultsOf(stream, child, from)[0]!.data.item.payload).toMatchObject({
        text: wrapper(grand, 'cancelled', 'Subagent cancelled'),
        metadata: { source: 'subagent', childID: grand, state: 'cancelled' },
      });
    }, 120_000);

    it('`DELETE` of a working child stops it and its own children and deletes them all (204; each is interrupted, then deleted); the parent keeps its call part (`completed`, `metadata.sessionID` of the deleted child), gets a cancelled result and a turn; the child is 404 for the record, messages and diff; the list of the parent has no child', async () => {
      const { instance, stream, parent, child, grand } = await tree(true);
      const from = stream.mark();
      expect(await instance.api('DELETE', `/api/session/${child}`)).toEqual({
        status: 204,
        body: '',
      });
      await sleep(LAG + 2500);
      const labels = new Map([
        [parent, 'root'],
        [child, 'child'],
        [grand, 'grand'],
      ]);
      const order = stream.events
        .slice(from)
        .filter((event) => /^session\.(deleted|execution\.(interrupted|started))$/.test(event.type))
        .map(
          (event) =>
            `${event.type.replace('session.', '')}:${labels.get(event.data.sessionID) ?? '?'}`,
        );
      for (const who of ['child', 'grand']) {
        expect(order.indexOf(`execution.interrupted:${who}`)).toBeGreaterThanOrEqual(0);
        expect(order.indexOf(`execution.interrupted:${who}`)).toBeLessThan(
          order.indexOf(`deleted:${who}`),
        );
      }
      expect(order).not.toContain('deleted:root');
      expect(order).toContain('execution.started:root');
      for (const id of [child, grand]) {
        expect(await instance.api('GET', `/api/session/${id}`)).toMatchObject({
          status: 404,
          body: { _tag: 'SessionNotFoundError', sessionID: id },
        });
      }
      expect((await instance.api('GET', `/api/session/${child}/message`)).status).toBe(404);
      expect((await instance.api('GET', `/api/session/${child}/diff`)).status).toBe(404);
      expect((await instance.api('GET', `/api/session?parentID=${parent}`)).body.data).toEqual([]);
      expect(await activity(instance, { root: parent, child, grand })).toEqual({
        root: 'idle',
        child: 'idle',
        grand: 'idle',
      });
      const history = await messages(instance, parent);
      const call = history
        .flatMap((message) => message.content ?? [])
        .find((part: any) => part.type === 'tool' && part.name === 'subagent');
      expect(call.state).toMatchObject({
        status: 'completed',
        metadata: { sessionID: child, status: 'running' },
      });
      expect(
        history
          .filter((message) => message.type === 'synthetic')
          .map((message) => message.metadata),
      ).toEqual([{ source: 'subagent', childID: child, agent: 'General', state: 'cancelled' }]);
    }, 120_000);

    it("`DELETE` of the root deletes every descendant, each interrupted first; `DELETE` of a finished child leaves the parent's history, call part and result as they are", async () => {
      {
        const { instance, stream, parent, child, grand } = await tree(true);
        const from = stream.mark();
        expect((await instance.api('DELETE', `/api/session/${parent}`)).status).toBe(204);
        await sleep(LAG + 2000);
        const events = stream.events.slice(from);
        for (const id of [child, grand]) {
          const interrupted = events.findIndex(
            (event) =>
              event.type === 'session.execution.interrupted' && event.data.sessionID === id,
          );
          const deleted = events.findIndex(
            (event) => event.type === 'session.deleted' && event.data.sessionID === id,
          );
          expect(interrupted).toBeGreaterThanOrEqual(0);
          expect(interrupted).toBeLessThan(deleted);
        }
        for (const id of [parent, child, grand]) {
          expect((await instance.api('GET', `/api/session/${id}`)).status).toBe(404);
        }
        expect(await activity(instance, { root: parent, child, grand })).toEqual({
          root: 'idle',
          child: 'idle',
          grand: 'idle',
        });
        await cleanUp();
      }
      {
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
        const before = await messages(instance, parent);
        expect((await instance.api('DELETE', `/api/session/${child!}`)).status).toBe(204);
        await sleep(LAG + 500);
        expect(await messages(instance, parent)).toEqual(before);
        expect(before.map((message) => message.type)).toContain('synthetic');
        expect((await instance.api('GET', `/api/session/${child!}`)).status).toBe(404);
        expect((await instance.api('GET', `/api/session?parentID=${parent}`)).body.data).toEqual(
          [],
        );
      }
    }, 180_000);
  });

  // ---------------------------------------------------------------------------------------------
  // P7: usage
  // ---------------------------------------------------------------------------------------------

  describe('P7 (FR-CHAT-08, SPEC-CHAT-14): usage', () => {
    it("every session has its own `tokens` and `cost`: a parent's total is its own steps (and its title request) and leaves out its children's, also at depth 2; `session.usage.updated` carries the session's running total, once per step (and the title); `session.step.ended` of every session reaches the one event stream, closed chat editor or not", async () => {
      const { mock, instance, stream, parent } = await start(deepConfig(2));
      mock.script(
        {
          kind: 'tools',
          when: fromParent,
          calls: [subagentCall('LVL1X')],
          usage: { prompt_tokens: 1000, completion_tokens: 100 },
        },
        {
          kind: 'tools',
          when: both(fromUser('LVL1X'), notAfterTool),
          calls: [subagentCall('LVL2X')],
          usage: { prompt_tokens: 200, completion_tokens: 20 },
        },
        {
          kind: 'text',
          when: fromUser('LVL2X'),
          text: 'Leaf.',
          usage: { prompt_tokens: 30, completion_tokens: 3 },
        },
      );
      await prompt(instance, parent, { text: 'PARENT' });
      await eventually('both results', () =>
        resultsOf(stream, parent).length > 0 ? true : undefined,
      );
      await settle(instance);
      const [child, grand] = descendantsOf(stream, parent);
      for (const [id, title] of [
        [parent, 100],
        [child!, 0],
        [grand!, 0],
      ] as const) {
        const session = await record(instance, id);
        const steps = eventsOf(stream, id).filter((event) => event.type === 'session.step.ended');
        const usage = eventsOf(stream, id).filter(
          (event) => event.type === 'session.usage.updated',
        );
        const sum = (pick: (tokens: any) => number) =>
          steps.reduce((total, step) => total + pick(step.data.tokens), 0);
        expect(steps.length).toBeGreaterThan(0);
        expect(session.tokens.input).toBe(sum((tokens) => tokens.input) + title);
        expect(session.tokens.output).toBe(sum((tokens) => tokens.output) + title / 10);
        expect(session.cost).toBeCloseTo(
          steps.reduce((total, step) => total + (step.data.cost as number), 0) + title * 0.000002,
          10,
        );
        expect(usage).toHaveLength(steps.length + (title > 0 ? 1 : 0));
        expect(usage.at(-1)!.data).toEqual({
          sessionID: id,
          tokens: session.tokens,
          cost: session.cost,
        });
        const inputs = usage.map((event) => event.data.tokens.input as number);
        expect(inputs).toEqual(inputs.toSorted((a, b) => a - b));
      }
      expect((await record(instance, grand!)).tokens).toEqual({
        input: 30,
        output: 3,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      });
      expect((await record(instance, child!)).tokens.input).toBeLessThan(
        (await record(instance, parent)).tokens.input,
      );
      // The call step of the child: its own 200 tokens, nothing of the grandchild's 30.
      expect(
        eventsOf(stream, child!).find((event) => event.type === 'session.step.ended')!.data.tokens,
      ).toEqual({ input: 200, output: 20, reasoning: 0, cache: { read: 0, write: 0 } });
      expect((await instance.api('GET', `/api/session/${child!}/context`)).status).toBe(200);
    }, 120_000);
  });
  // ---------------------------------------------------------------------------------------------
  // P9: events (recorded only)
  // ---------------------------------------------------------------------------------------------

  describe('P9 (F10 of #17, recorded only): jobs', () => {
    it("a subagent is a job: `experimental.job.updated` has it `running` when the child starts and `completed` (with `time.completed`) when its round ends; `GET /api/experimental/job` lists it while it runs (`sessionID`, `descendants`, `kind` filters) and no more afterwards; the job's `id` is the child's session ID", async () => {
      const { mock, instance, stream, parent } = await start();
      const release = gate();
      mock.script(
        { kind: 'tools', when: fromParent, calls: [subagentCall('CH1X')] },
        { kind: 'text', when: fromUser('CH1X'), text: 'One.', after: release.promise },
      );
      await prompt(instance, parent, { text: 'PARENT' });
      await asked(mock, 'CH1X');
      const [child] = await waitChildren(stream, parent);
      const job = {
        kind: 'subagent',
        id: child,
        sessionID: parent,
        status: 'running',
        title: 'Child task',
        time: { started: expect.any(Number) },
        childSessionID: child,
        agent: 'General',
        description: 'Child task',
      };
      for (const query of [
        `?sessionID=${parent}`,
        `?sessionID=${parent}&descendants=true&kind=subagent`,
      ]) {
        expect((await instance.api('GET', `/api/experimental/job${query}`)).body.data).toEqual([
          job,
        ]);
      }
      expect(
        (await instance.api('GET', `/api/experimental/job?sessionID=${parent}&kind=shell`)).body
          .data,
      ).toEqual([]);
      release.open();
      await settle(instance, 1200);
      const updates = stream.events.filter((event) => event.type === 'experimental.job.updated');
      expect(updates.map((event) => event.data.info.status)).toEqual(['running', 'completed']);
      expect(updates[0]!.data.info).toEqual(job);
      expect(updates[1]!.data.info).toEqual({
        ...job,
        status: 'completed',
        time: { started: expect.any(Number), completed: expect.any(Number) },
      });
      expect(
        (await instance.api('GET', `/api/experimental/job?sessionID=${parent}&descendants=true`))
          .body.data,
      ).toEqual([]);
    }, 120_000);

    it("`POST /api/experimental/job/{childID}/cancel` stops the child like an interrupt (204): the job is `cancelled`, the child's outcome `interrupted`, and the parent gets the cancelled result and a turn", async () => {
      const { mock, instance, stream, parent } = await start();
      mock.script(
        { kind: 'tools', when: fromParent, calls: [subagentCall('CH1X')] },
        { kind: 'hang', when: fromUser('CH1X') },
      );
      await prompt(instance, parent, { text: 'PARENT' });
      await asked(mock, 'CH1X');
      const [child] = await waitChildren(stream, parent);
      const running = await eventually('the job update', () =>
        stream.events.find(
          (event) => event.type === 'experimental.job.updated' && event.data.info.id === child,
        ),
      );
      const from = stream.events.indexOf(running) + 1;
      expect((await instance.api('POST', `/api/experimental/job/${child!}/cancel`)).status).toBe(
        204,
      );
      await eventually('the result', () =>
        resultsOf(stream, parent, from).length > 0 ? true : undefined,
      );
      await settle(instance, 1200);
      expect(
        stream.events
          .slice(from)
          .filter((event) => event.type === 'experimental.job.updated')
          .map((event) => event.data.info.status),
      ).toEqual(['cancelled']);
      expect((await record(instance, child!)).outcome).toBe('interrupted');
      expect(resultsOf(stream, parent, from)[0]!.data.item.payload.metadata.state).toBe(
        'cancelled',
      );
      expect(typesOf(stream, parent, from)).toContain('session.execution.started');
    }, 120_000);
  });
});
