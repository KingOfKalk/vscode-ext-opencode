// Probes for the open spec items about sessions (overview §7 OS-1, OS-2; SPEC-INST-07, SPEC-CHAT-07,
// SPEC-CHAT-09, SPEC-SUB-05). Each pins the behaviour the specs now rely on and fails when a
// version changes it.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { commandSource } from '../../src/chat/commandSource';
import {
  cleanUp,
  createSession,
  eventually,
  eventsOf,
  type EventStream,
  executionEnd,
  type Instance,
  prepare,
  prompt,
  runTurn,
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
} from './mock-llm';
import { TARGETS } from './versions';

afterEach(cleanUp);

const asked = (mock: MockLlm, marker: string) =>
  eventually(`the model got ${marker}`, () =>
    mock.turns().some(fromUser(marker)) ? true : undefined,
  );

/** The `session.execution.started` of a session, also one the stream got before. */
const turnStarted = (stream: EventStream, sessionID: string) =>
  stream.waitFor(
    `${sessionID} started`,
    (event) => event.type === 'session.execution.started' && event.data.sessionID === sessionID,
  );

const subagentCall = (prompt: string) => ({
  name: 'subagent',
  args: { agent: 'general', description: 'Child task', prompt },
});

/** A rule of the `permissions` list of the user config. */
const rule = (action: string, resource: string, effect: 'allow' | 'ask' | 'deny') => ({
  action,
  resource,
  effect,
});

/** The last user message of a model request as text (the parts of a message as JSON). */
const lastUserText = (request: LoggedRequest): string => {
  const content = request.body.messages
    ?.filter((message) => message.role === 'user')
    .at(-1)?.content;
  return typeof content === 'string' ? content : JSON.stringify(content);
};

describe.each(TARGETS)('OpenCode $version', ({ binary }) => {
  it('OS-1: a child session copies the metadata of its parent at creation and keeps its own copy', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const parent = await createSession(instance, sandbox.work, {
      metadata: { vscodeExt: { reviewMode: 'perTask' } },
    });
    // Changed after creation: the child gets the value at its own creation.
    await instance.api('PATCH', `/api/session/${parent.id as string}`, {
      metadata: { vscodeExt: { reviewMode: 'perChange', approvalMode: 'unattended' } },
    });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [subagentCall('CHILD')],
      },
      { kind: 'hang', when: fromUser('CHILD') },
    );
    await prompt(instance, parent.id, { text: 'PARENT' });
    const created = await stream.waitFor(
      'child session.created',
      (event) => event.type === 'session.created' && event.data.parentID === parent.id,
    );
    const child = created.data.sessionID as string;
    const inherited = { vscodeExt: { reviewMode: 'perChange', approvalMode: 'unattended' } };
    expect(created.data.metadata).toEqual(inherited);
    expect((await instance.api('GET', `/api/session/${child}`)).body.data.metadata).toEqual(
      inherited,
    );

    // A later change of the parent does not reach the child.
    await instance.api('PATCH', `/api/session/${parent.id as string}`, {
      metadata: { vscodeExt: { reviewMode: 'perTask' } },
    });
    await stream.waitFor(
      'the parent metadata changed',
      (event) =>
        event.type === 'session.metadata.updated' &&
        event.data.sessionID === parent.id &&
        event.data.metadata.vscodeExt.reviewMode === 'perTask',
    );
    expect((await instance.api('GET', `/api/session/${child}`)).body.data.metadata).toEqual(
      inherited,
    );
    expect(typesOf(stream, child)).not.toContain('session.metadata.updated');
    mock.release();
  });

  it('SPEC-CHG-11: PATCH with `metadata` replaces the whole object; the event carries the new object; a PATCH without it, or with null, keeps it', async () => {
    const { sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const session = await createSession(instance, sandbox.work);
    // A new session has no metadata at all.
    expect(session.metadata).toBeUndefined();
    const path = `/api/session/${session.id as string}`;
    const patch = async (body: Record<string, unknown>) =>
      (await instance.api('PATCH', path, body)).status;
    const metadata = async () => (await instance.api('GET', path)).body.data.metadata;
    const modes = { 'vscodeExt.modes': { review: 'perTask', approval: 'unattended' } };
    const grants = { 'vscodeExt.grants': [{ sessionID: session.id, action: 'shell' }] };

    // Two keys written one after the other: the second write drops the first key.
    expect(await patch({ metadata: modes })).toBe(204);
    expect(await patch({ metadata: grants })).toBe(204);
    expect(await metadata()).toEqual(grants);
    // Nested objects are replaced too, not merged.
    await patch({ metadata: { a: { x: 1 }, b: 1 } });
    await patch({ metadata: { a: { y: 2 } } });
    expect(await metadata()).toEqual({ a: { y: 2 } });
    // Read, modify, write keeps both keys.
    await patch({ metadata: { ...(await metadata()), ...modes, ...grants } });
    expect(await metadata()).toEqual({ a: { y: 2 }, ...modes, ...grants });
    // The stream is not ordered with the API responses (#41): wait for the last of the five events
    // before listing them all.
    await stream.waitFor(
      'the last metadata update',
      (event) =>
        event.type === 'session.metadata.updated' &&
        event.data.metadata.a?.y === 2 &&
        'vscodeExt.modes' in event.data.metadata,
    );
    const events = stream.events
      .filter((event) => event.type === 'session.metadata.updated')
      .map((event) => event.data.metadata);
    expect(events).toEqual([
      modes,
      grants,
      { a: { x: 1 }, b: 1 },
      { a: { y: 2 } },
      { a: { y: 2 }, ...modes, ...grants },
    ]);

    // A title, rules or `metadata: null` leave the metadata as it is; a non-object is refused.
    const kept = await metadata();
    expect(await patch({ title: 'Renamed' })).toBe(204);
    expect(await patch({ permissions: [] })).toBe(204);
    expect(await patch({ metadata: null })).toBe(204);
    expect(await patch({ metadata: [1] })).toBe(400);
    expect(await metadata()).toEqual(kept);
    // An empty object clears it.
    expect(await patch({ metadata: {} })).toBe(204);
    expect(await metadata()).toEqual({});

    // Two writes at the same time: one of them wins whole, nothing is merged.
    await Promise.all([patch({ metadata: { first: 1 } }), patch({ metadata: { second: 2 } })]);
    expect([{ first: 1 }, { second: 2 }]).toContainEqual(await metadata());
  });

  it('SPEC-INST-07: after a SIGKILL during a later turn, the record keeps the busy time of that turn, later than the idle time and the outcome of the turn before', async () => {
    const { mock, sandbox } = await prepare();
    const first = await startOpencode({ binary, sandbox });
    const stream = await first.events();
    const session = await createSession(first, sandbox.work);
    const path = `/api/session/${session.id as string}`;
    await runTurn(first, stream, session.id, 'ONE');
    const done = (await first.api('GET', path)).body.data;
    expect(done.outcome).toBe('succeeded');
    expect(done.time.idle).toBeGreaterThanOrEqual(done.time.busy);

    // The times are milliseconds: the next turn starts at least one later.
    await sleep(10);
    mock.script({ kind: 'hang', when: fromUser('TWO') });
    await prompt(first, session.id, { text: 'TWO' });
    await asked(mock, 'TWO');
    const working = (await first.api('GET', path)).body.data;
    // While it works: a new busy time; the idle time and the outcome are still those of turn one.
    expect(working.time.busy).toBeGreaterThan(done.time.idle);
    expect(working.time.idle).toBe(done.time.idle);
    expect(working.outcome).toBe('succeeded');

    first.child.kill('SIGKILL');
    await first.exited;
    const second = await startOpencode({ binary, sandbox });
    const after = (await second.api('GET', path)).body.data;
    expect(after.time).toMatchObject({ busy: working.time.busy, idle: done.time.idle });
    expect(after.outcome).toBe('succeeded');
    expect((await second.api('GET', '/api/session/active')).body).toEqual({ data: {} });
  });

  describe('OS-2: an orphaned session in its own database', () => {
    /** Starts a hanging turn and a pending permission, then ends instance A the given way. */
    async function orphan(end: (instance: Instance) => Promise<unknown>) {
      const { mock, sandbox } = await prepare();
      writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
      const first = await startOpencode({ binary, sandbox });
      const stream = await first.events();
      const busy = await createSession(first, sandbox.work);
      const waiting = await createSession(first, sandbox.work);
      mock.script(
        { kind: 'hang', when: fromUser('ORPHAN') },
        {
          kind: 'tools',
          when: both(fromUser('PERMISSION'), notAfterTool),
          calls: [{ name: 'read', args: { path: '.env' } }],
        },
      );
      await prompt(first, busy.id, { text: 'ORPHAN' });
      await prompt(first, waiting.id, { text: 'PERMISSION' });
      await asked(mock, 'ORPHAN');
      await stream.waitFor('permission.asked', (event) => event.type === 'permission.asked');
      await end(first);
      const requests = mock.turns().length;

      const second = await startOpencode({ binary, sandbox });
      return {
        mock,
        sandbox,
        second,
        busy: busy.id as string,
        waiting: waiting.id as string,
        requests,
      };
    }

    async function expectCleanContinue(setup: Awaited<ReturnType<typeof orphan>>): Promise<void> {
      const { mock, second, busy, waiting, requests } = setup;
      // Nothing resumes the old turn and nothing reports it as running.
      await sleep(1500);
      expect(mock.turns().length).toBe(requests);
      expect((await second.api('GET', '/api/session/active')).body).toEqual({ data: {} });
      // The old turn left a busy time without an idle time and no outcome (SPEC-INST-07).
      for (const id of [busy, waiting]) {
        const session = (await second.api('GET', `/api/session/${id}`)).body.data;
        expect(session.time.busy).toEqual(expect.any(Number));
        expect(session.time.idle).toBeUndefined();
        expect(session.outcome).toBeUndefined();
      }
      // The pending permission is gone.
      expect((await second.api('GET', '/api/permission/request')).body.data).toEqual([]);
      expect((await second.api('GET', `/api/session/${waiting}/permission`)).body.data).toEqual([]);
      // No API releases the old claim, and none is needed.
      expect((await second.api('POST', `/api/session/${busy}/interrupt`)).body).toEqual({
        interrupted: false,
      });
      const stream = await second.events();
      mock.script({ kind: 'text', when: fromUser('CONTINUE'), text: 'Continued.' });
      const end = await runTurn(second, stream, busy, 'CONTINUE');
      expect(end.type).toBe('session.execution.succeeded');
      await sleep(500);
      // One new request: no block, no second run of the old turn.
      expect(mock.turns().length).toBe(requests + 1);
      expect(
        typesOf(stream, busy).filter((type) => type === 'session.execution.started'),
      ).toHaveLength(1);
      const session = (await second.api('GET', `/api/session/${busy}`)).body.data;
      expect(session).toMatchObject({ outcome: 'succeeded', time: { idle: expect.any(Number) } });
    }

    it('continues cleanly with a new prompt after the instance ended by stdin EOF', async () => {
      const setup = await orphan((instance) => instance.stop());
      const history = (await setup.second.api('GET', `/api/session/${setup.busy}/message`)).body
        .data;
      // Ended in order: the step is marked interrupted.
      expect(history[0]).toMatchObject({
        type: 'assistant',
        error: { type: 'aborted', message: 'Step interrupted' },
        time: { completed: expect.any(Number) },
      });
      await expectCleanContinue(setup);
    });

    it('continues cleanly with a new prompt after the instance was killed', async () => {
      const setup = await orphan(async (instance) => {
        instance.child.kill('SIGKILL');
        await instance.exited;
      });
      // Killed: nothing marks the turn; there may be no assistant message at all.
      const history = (await setup.second.api('GET', `/api/session/${setup.busy}/message`)).body
        .data as any[];
      for (const message of history) {
        expect(message.type).not.toBe('idle');
        expect(message.error).toBeUndefined();
      }
      await expectCleanContinue(setup);
    });
  });

  // The event stream is not ordered with the API responses or the model's requests (#41): the
  // started event of the BUSY turn can arrive after the model got BUSY and after the queued prompts
  // were answered. So these probes count from that event, not from the stream position after a
  // call, and wait for the session to be idle (`POST .../wait`, which also waits out a turn that
  // starts when the stopped one settles) instead of watching the stream for a while.
  /** A BUSY turn with `count` queued prompts `HELD-<n>-END`, interrupted. */
  async function interruptWithQueued(count: number) {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    mock.script({ kind: 'hang', when: fromUser('BUSY') });
    await prompt(instance, id, { text: 'BUSY' });
    await asked(mock, 'BUSY');
    const started = await turnStarted(stream, id);
    // "-END": no text is part of another (HELD-1, HELD-10).
    const texts = Array.from({ length: count }, (_, index) => `HELD-${String(index)}-END`);
    const held: string[] = [];
    for (const text of texts)
      held.push((await prompt(instance, id, { text, delivery: 'queue' })).id);
    expect((await instance.api('POST', `/api/session/${id}/interrupt`)).body).toEqual({
      interrupted: true,
    });
    const from = stream.events.indexOf(started) + 1;
    return { mock, instance, stream, id, held, texts, from };
  }

  const waitIdle = async (instance: Instance, id: string) =>
    expect((await instance.api('POST', `/api/experimental/session/${id}/wait`)).status).toBe(204);

  /** The prompt of every model turn after BUSY, in order: one of `texts`, else "?". */
  const turnsAfterBusy = (mock: MockLlm, texts: string[]) =>
    mock
      .turns()
      .filter((turn) => !fromUser('BUSY')(turn))
      .map((turn) => texts.find((text) => fromUser(text)(turn)) ?? '?');

  it.each([0, 1, 3, 30])(
    'SPEC-CHAT-07: %i queued messages stay in the inbox after an interrupt and do not start a turn',
    async (count) => {
      const { mock, instance, stream, id, held, texts, from } = await interruptWithQueued(count);
      const end = await executionEnd(stream, id, { from });
      expect(end.type).toBe('session.execution.interrupted');
      await waitIdle(instance, id);

      expect(turnsAfterBusy(mock, texts)).toEqual([]);
      expect((await instance.api('GET', `/api/session/${id}`)).body.data.outcome).toBe(
        'interrupted',
      );
      const inbox = (await instance.api('GET', `/api/session/${id}/inbox`)).body.data as any[];
      expect(inbox.map((item) => [item.id, item.delivery])).toEqual(
        held.map((item) => [item, 'queue']),
      );
      expect((await instance.api('GET', '/api/session/active')).body).toEqual({ data: {} });
      expect(typesOf(stream, id, stream.events.indexOf(end))).not.toContain(
        'session.execution.started',
      );
    },
  );

  // A queued prompt that reaches OpenCode before the stopped turn has settled is a new wake-up and
  // starts an execution at settle; one that comes later wakes the idle session. Either way that
  // execution delivers the held messages first, oldest first, one turn each, then the new one.
  it.each([0, 1, 3, 30])(
    'SPEC-CHAT-07: a queued prompt after an interrupt starts one execution that delivers the %i held messages first, in order, then itself',
    async (count) => {
      const { mock, instance, stream, id, texts, from } = await interruptWithQueued(count);
      await prompt(instance, id, { text: 'LATE', delivery: 'queue' });
      const end = await executionEnd(stream, id, { from });
      expect(end.type).toBe('session.execution.interrupted');
      await waitIdle(instance, id);

      expect(turnsAfterBusy(mock, [...texts, 'LATE'])).toEqual([...texts, 'LATE']);
      expect((await instance.api('GET', `/api/session/${id}`)).body.data.outcome).toBe('succeeded');
      expect((await instance.api('GET', `/api/session/${id}/inbox`)).body.data).toEqual([]);
      const after = await executionEnd(stream, id, { from: stream.events.indexOf(end) + 1 });
      expect(after.type).toBe('session.execution.succeeded');
      expect(
        typesOf(stream, id, stream.events.indexOf(end)).filter(
          (type) => type === 'session.execution.started',
        ),
      ).toHaveLength(1);
    },
  );

  // v0.4.0 probes P1 to P3 (#163): "Send now", steering and removing held items.
  /** The IDs of the held items in the inbox, oldest first. */
  const inboxOf = async (instance: Instance, id: string) =>
    (await instance.api('GET', `/api/session/${id}/inbox`)).body.data as any[];

  const startedAfter = (stream: EventStream, id: string, index: number) =>
    typesOf(stream, id, index).filter((type) => type === 'session.execution.started').length;

  it.each([0, 1, 3, 30])(
    'SPEC-CHAT-07 (P1): PATCH {delivery: "steer"} on the last of %i held items of an idle session starts one execution that delivers it first, then the others oldest first, one turn each',
    async (count) => {
      const { mock, instance, stream, id, held, texts, from } = await interruptWithQueued(count);
      const end = await executionEnd(stream, id, { from });
      await waitIdle(instance, id);
      const after = stream.events.indexOf(end) + 1;
      const target = held.at(-1);

      if (target === undefined) {
        // Nothing held, nothing to steer: an ID the inbox does not hold is a conflict (409), a
        // malformed one a bad request (400); no execution starts.
        const patch = (inboxID: string) =>
          instance.api('PATCH', `/api/session/${id}/inbox/${inboxID}`, { delivery: 'steer' });
        expect((await patch('msg_unknown')).status).toBe(409);
        expect((await patch('unknown')).status).toBe(400);
        await sleep(500);
        expect(turnsAfterBusy(mock, texts)).toEqual([]);
        expect(startedAfter(stream, id, after)).toBe(0);
        return;
      }
      const patched = await instance.api('PATCH', `/api/session/${id}/inbox/${target}`, {
        delivery: 'steer',
      });
      expect(patched.status).toBe(204);
      const done = await executionEnd(stream, id, { from: after });
      expect(done.type).toBe('session.execution.succeeded');
      await waitIdle(instance, id);

      // The steered item first, then the others in the order they were sent: one turn each.
      expect(turnsAfterBusy(mock, texts)).toEqual([texts.at(-1), ...texts.slice(0, -1)]);
      expect(await inboxOf(instance, id)).toEqual([]);
      expect((await instance.api('GET', `/api/session/${id}`)).body.data.outcome).toBe('succeeded');
      // One execution; its start is preceded by the change of delivery.
      expect(startedAfter(stream, id, after)).toBe(1);
      const types = typesOf(stream, id, after);
      expect(types.indexOf('session.inbox.delivery.changed')).toBeLessThan(
        types.indexOf('session.execution.started'),
      );
      expect(
        eventsOf(stream, id, after).find((event) => event.type === 'session.inbox.delivery.changed')
          ?.data,
      ).toEqual({ sessionID: id, inboxID: target, delivery: 'steer' });
      expect(types.filter((type) => type === 'session.inbox.delivered')).toHaveLength(count);
    },
  );

  it.each([
    [0, 'first'],
    [1, 'middle'],
  ])(
    'SPEC-CHAT-07 (P1): steering the item at position %i (%s) of 3 held items delivers it first and the other two in order',
    async (position) => {
      const { mock, instance, stream, id, held, texts, from } = await interruptWithQueued(3);
      const end = await executionEnd(stream, id, { from });
      await waitIdle(instance, id);
      expect(
        (
          await instance.api('PATCH', `/api/session/${id}/inbox/${held[position]!}`, {
            delivery: 'steer',
          })
        ).status,
      ).toBe(204);
      await executionEnd(stream, id, { from: stream.events.indexOf(end) + 1 });
      await waitIdle(instance, id);
      expect(turnsAfterBusy(mock, texts)).toEqual([
        texts[position],
        ...texts.filter((_, index) => index !== position),
      ]);
      expect(await inboxOf(instance, id)).toEqual([]);
    },
  );

  it.each(['queue', 'steer'] as const)(
    'SPEC-CHAT-07 (P1): a held item patched to steer during a running turn joins that turn at its next step (delivery %s before the patch)',
    async (before) => {
      const { mock, sandbox } = await prepare();
      writeFileSync(join(sandbox.work, 'a.txt'), 'hello\n');
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      const id = (await createSession(instance, sandbox.work)).id as string;
      let release = () => {};
      const stepMayEnd = new Promise<void>((resolve) => {
        release = resolve;
      });
      // Step one calls a tool once it may; step two (after the tool result) answers.
      mock.script({
        kind: 'tools',
        when: both(fromUser('BUSY'), notAfterTool),
        calls: [{ name: 'read', args: { path: 'a.txt' } }],
        after: stepMayEnd,
      });
      await prompt(instance, id, { text: 'BUSY' });
      await asked(mock, 'BUSY');
      const item = await prompt(instance, id, { text: 'ITEM', delivery: before });
      expect(item.delivery).toBe(before);
      // An item that is steered already cannot be steered again (409); it joins the turn all the same.
      const patched = await instance.api('PATCH', `/api/session/${id}/inbox/${item.id as string}`, {
        delivery: 'steer',
      });
      expect(patched.status).toBe(before === 'queue' ? 204 : 409);
      release();
      await eventually('the turn ends', async () =>
        (await inboxOf(instance, id)).length === 0 && mock.turns().length === 2 ? true : undefined,
      );
      await waitIdle(instance, id);
      // The second request of the same turn has the tool result, then the item.
      const roles = mock.turns().map((turn) => turn.body.messages?.map((m) => m.role).join(','));
      expect(roles).toEqual(['system,user', 'system,user,assistant,tool,user']);
      expect(fromUser('ITEM')(mock.turns()[1]!)).toBe(true);
      await executionEnd(stream, id);
      expect(startedAfter(stream, id, 0)).toBe(1);
    },
  );

  it('SPEC-CHAT-07 (P1): a held item that is not patched waits for the end of the running turn, then runs as its own turn of the same execution', async () => {
    const { mock, sandbox } = await prepare();
    writeFileSync(join(sandbox.work, 'a.txt'), 'hello\n');
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    let release = () => {};
    const stepMayEnd = new Promise<void>((resolve) => {
      release = resolve;
    });
    mock.script({
      kind: 'tools',
      when: both(fromUser('BUSY'), notAfterTool),
      calls: [{ name: 'read', args: { path: 'a.txt' } }],
      after: stepMayEnd,
    });
    await prompt(instance, id, { text: 'BUSY' });
    await asked(mock, 'BUSY');
    await prompt(instance, id, { text: 'ITEM', delivery: 'queue' });
    release();
    await eventually('the item was answered', () => (mock.turns().length === 3 ? true : undefined));
    await waitIdle(instance, id);
    const roles = mock.turns().map((turn) => turn.body.messages?.map((m) => m.role).join(','));
    // BUSY's own two steps first (tool call, answer); the item only afterwards.
    expect(roles).toEqual([
      'system,user',
      'system,user,assistant,tool',
      'system,user,assistant,tool,assistant,user',
    ]);
    await executionEnd(stream, id);
    expect(startedAfter(stream, id, 0)).toBe(1);
  });

  it('SPEC-CHAT-07 (P2): the result of a subagent that reaches a stopped parent starts one execution of the parent that delivers the result first, then the held items, one turn each', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const parent = await createSession(instance, sandbox.work);
    let answerChild = () => {};
    const childMayAnswer = new Promise<void>((resolve) => {
      answerChild = resolve;
    });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [subagentCall('CHILD')],
      },
      // The parent's second step never ends: it is "busy" until it is stopped.
      { kind: 'hang', when: both(fromUser('PARENT'), afterTool) },
      { kind: 'text', when: fromUser('CHILD'), text: 'Child result.', after: childMayAnswer },
    );
    await prompt(instance, parent.id, { text: 'PARENT' });
    const created = await stream.waitFor(
      'child session.created',
      (event) => event.type === 'session.created' && event.data.parentID === parent.id,
    );
    const child = created.data.sessionID as string;
    await eventually('the parent step and the child ask the model', () =>
      mock.turns().filter(fromUser('PARENT')).length >= 2 && mock.turns().some(fromUser('CHILD'))
        ? true
        : undefined,
    );
    for (const index of [0, 1]) {
      await prompt(instance, parent.id, { text: `HELD-${String(index)}-END`, delivery: 'queue' });
    }
    // Stops the parent only: its child goes on.
    await instance.api('POST', `/api/session/${parent.id as string}/interrupt`);
    await stream.waitFor(
      'the parent was interrupted',
      (event) =>
        event.type === 'session.execution.interrupted' && event.data.sessionID === parent.id,
    );
    await waitIdle(instance, parent.id as string);
    expect((await instance.api('GET', '/api/session/active')).body.data).toEqual({
      [child]: { type: 'running' },
    });
    expect(await inboxOf(instance, parent.id as string)).toHaveLength(2);

    const answered = stream.mark();
    const requests = mock.turns().length;
    answerChild();
    const result = await stream.waitFor(
      'background result in the parent inbox',
      (event) =>
        event.type === 'session.inbox.enqueued' &&
        event.data.sessionID === parent.id &&
        event.data.item.type === 'synthetic',
      { from: answered },
    );
    expect(result.data.item.delivery).toBe('steer');
    expect((await executionEnd(stream, parent.id, { from: answered })).type).toBe(
      'session.execution.succeeded',
    );
    await waitIdle(instance, parent.id as string);

    // One execution: the result (steered), then the held items in their order.
    const turns = mock.turns().slice(requests);
    expect(turns).toHaveLength(3);
    expect(lastUserText(turns[0]!)).toContain('<background-result kind="subagent"');
    expect(fromUser('HELD-0-END')(turns[1]!)).toBe(true);
    expect(fromUser('HELD-1-END')(turns[2]!)).toBe(true);
    expect(startedAfter(stream, parent.id, answered)).toBe(1);
    expect(await inboxOf(instance, parent.id as string)).toEqual([]);
  });

  it('SPEC-CHAT-05 (P3): DELETE removes a held item and says so with `session.inbox.cancelled`, which carries no payload; the item keeps its files, agents and mentions until then', async () => {
    const { mock, sandbox } = await prepare();
    writeFileSync(join(sandbox.work, 'a.txt'), 'hello a\n');
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    mock.script({ kind: 'hang', when: fromUser('BUSY') });
    await prompt(instance, id, { text: 'BUSY' });
    await asked(mock, 'BUSY');
    const files = [
      {
        uri: `file://${join(sandbox.work, 'a.txt')}`,
        mention: { start: 5, end: 11, text: '@a.txt' },
      },
    ];
    const agents = [{ name: 'general', mention: { start: 0, end: 4, text: '@gen' } }];
    const item = await prompt(instance, id, {
      text: '@gen @a.txt',
      delivery: 'queue',
      files,
      agents,
    });
    // The file is read at the send: the item carries its content (base64), its name and MIME type.
    const kept = {
      text: '@gen @a.txt',
      files: [
        {
          data: Buffer.from('hello a\n').toString('base64'),
          mime: 'text/plain',
          name: 'a.txt',
          source: { type: 'uri', uri: files[0]!.uri },
          mention: files[0]!.mention,
        },
      ],
      agents,
    };
    expect(item.payload).toEqual(kept);
    expect((await inboxOf(instance, id))[0].payload).toEqual(kept);
    const enqueued = await stream.waitFor(
      'the item is enqueued',
      (event) => event.type === 'session.inbox.enqueued' && event.data.inboxID === item.id,
    );
    expect(enqueued.data.item).toEqual({ type: 'user', payload: kept, delivery: 'queue' });

    const from = stream.mark();
    expect(
      (await instance.api('DELETE', `/api/session/${id}/inbox/${item.id as string}`)).status,
    ).toBe(204);
    const cancelled = await stream.waitFor(
      'the item is cancelled',
      (event) => event.type === 'session.inbox.cancelled',
      { from },
    );
    expect(cancelled.data).toEqual({ sessionID: id, inboxID: item.id });
    expect(await inboxOf(instance, id)).toEqual([]);
    await instance.api('POST', `/api/session/${id}/interrupt`);
    await executionEnd(stream, id, { from });
    await waitIdle(instance, id);
    // Never delivered: no turn after BUSY, no `delivered` event, nothing in the history.
    expect(turnsAfterBusy(mock, ['@gen'])).toEqual([]);
    expect(typesOf(stream, id, from)).not.toContain('session.inbox.delivered');
    const history = (await instance.api('GET', `/api/session/${id}/message`)).body.data as any[];
    expect(history.filter((message) => message.type === 'user').map((m) => m.text)).toEqual([
      'BUSY',
    ]);
  });

  it('SPEC-CHAT-05 (P3): DELETE of an item that was already delivered, or that never existed, is a silent no-op (204, no event); the delivered message keeps its files and agents', async () => {
    const { mock, sandbox } = await prepare();
    writeFileSync(join(sandbox.work, 'a.txt'), 'hello a\n');
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    let release = () => {};
    const mayEnd = new Promise<void>((resolve) => {
      release = resolve;
    });
    mock.script({ kind: 'text', text: 'Done.', when: fromUser('BUSY'), after: mayEnd });
    await prompt(instance, id, { text: 'BUSY' });
    await asked(mock, 'BUSY');
    const uri = `file://${join(sandbox.work, 'a.txt')}`;
    const item = await prompt(instance, id, {
      text: 'ITEM',
      delivery: 'queue',
      files: [{ uri }],
      agents: [{ name: 'general' }],
    });
    release();
    await stream.waitFor(
      'the item is delivered',
      (event) => event.type === 'session.inbox.delivered' && event.data.inboxID === item.id,
    );
    await eventually('the turn of the item ended', () =>
      mock.turns().some(fromUser('ITEM')) ? true : undefined,
    );
    await waitIdle(instance, id);

    await executionEnd(stream, id);
    const from = stream.mark();
    for (const inboxID of [item.id as string, 'msg_never_existed']) {
      expect((await instance.api('DELETE', `/api/session/${id}/inbox/${inboxID}`)).status).toBe(
        204,
      );
    }
    // Malformed IDs are refused; PATCH on a delivered item is a conflict.
    expect((await instance.api('DELETE', `/api/session/${id}/inbox/nope`)).status).toBe(400);
    expect(
      (
        await instance.api('PATCH', `/api/session/${id}/inbox/${item.id as string}`, {
          delivery: 'steer',
        })
      ).status,
    ).toBe(409);
    await sleep(500);
    expect(typesOf(stream, id, from)).toEqual([]);
    const history = (await instance.api('GET', `/api/session/${id}/message`)).body.data as any[];
    const delivered = history.find((message) => message.type === 'user' && message.text === 'ITEM');
    expect(delivered).toMatchObject({
      id: item.id,
      files: [{ mime: 'text/plain', name: 'a.txt', source: { type: 'uri', uri } }],
      agents: [{ name: 'general' }],
    });
  });

  it('SPEC-SUB-05: a subagent result reaches the parent through its inbox and starts a parent turn', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const parent = await createSession(instance, sandbox.work);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [subagentCall('CHILD')],
      },
      { kind: 'text', when: fromUser('CHILD'), text: 'Child result.' },
    );
    await prompt(instance, parent.id, { text: 'PARENT' });
    const created = await stream.waitFor(
      'child session.created',
      (event) => event.type === 'session.created' && event.data.parentID === parent.id,
    );
    const child = created.data.sessionID as string;
    const result = await stream.waitFor(
      'background result in the parent inbox',
      (event) =>
        event.type === 'session.inbox.enqueued' &&
        event.data.sessionID === parent.id &&
        event.data.item.type === 'synthetic',
    );
    expect(result.data.item).toMatchObject({
      type: 'synthetic',
      payload: {
        text: expect.stringContaining(
          `<background-result kind="subagent" sessionID="${child}" state="completed"`,
        ),
        metadata: { source: 'subagent', childID: child, state: 'completed' },
      },
    });
    expect(result.data.item.payload.text).toContain('Child result.');
    const index = stream.events.indexOf(result);
    await stream.waitFor(
      'the parent turn after the result',
      (event) => event.type === 'session.execution.started' && event.data.sessionID === parent.id,
      { from: index },
    );
    expect((await executionEnd(stream, parent.id, { from: index })).type).toBe(
      'session.execution.succeeded',
    );
  });

  describe('SPEC-SUB-02: the subagent call names its child in `metadata.sessionID` of its first progress event and its result, which the durable record keeps; the child record has the outcome and its busy and idle times', () => {
    /** A `subagent` call whose child answers or hangs; resolves when the child's execution ended. */
    async function run(child: 'answers' | 'stopped') {
      const { mock, sandbox } = await prepare();
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      const parent = await createSession(instance, sandbox.work);
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser('PARENT'), notAfterTool),
          calls: [subagentCall('CHILD')],
        },
        child === 'answers'
          ? { kind: 'text', when: fromUser('CHILD'), text: 'Child result.' }
          : { kind: 'hang', when: fromUser('CHILD') },
      );
      await prompt(instance, parent.id, { text: 'PARENT' });
      const created = await stream.waitFor(
        'child session.created',
        (event) => event.type === 'session.created' && event.data.parentID === parent.id,
      );
      const childID = created.data.sessionID as string;
      const call = (type: string) =>
        stream.waitFor(
          `the subagent call's ${type}`,
          (event) => event.type === type && event.data.sessionID === parent.id,
        );
      const progress = await call('session.tool.progress');
      const success = await call('session.tool.success');
      // The first progress event names the child; the call returns at once (SPEC-SUB-04).
      expect(eventsOf(stream, parent.id).find((e) => e.type === 'session.tool.progress')).toBe(
        progress,
      );
      expect(progress.data.metadata).toMatchObject({ sessionID: childID });
      expect(success.data.metadata).toMatchObject({ sessionID: childID });
      expect(success.data.content[0].text).toContain(`sessionID: ${childID}`);
      if (child === 'stopped') {
        await asked(mock, 'CHILD');
        // While it works: a busy time, no idle time and no outcome yet.
        const working = (await instance.api('GET', `/api/session/${childID}`)).body.data;
        expect(working.time.busy).toEqual(expect.any(Number));
        expect(working.time.idle).toBeUndefined();
        expect(working.outcome).toBeUndefined();
        await instance.api('POST', `/api/session/${childID}/interrupt`);
      }
      const end = await executionEnd(stream, childID);
      const started = await stream.waitFor(
        'the child execution started',
        (event) => event.type === 'session.execution.started' && event.data.sessionID === childID,
      );
      const history = (await instance.api('GET', `/api/session/${parent.id as string}/message`))
        .body.data as any[];
      const record = history
        .flatMap((message) => (message.type === 'assistant' ? message.content : []))
        .find((part: any) => part.type === 'tool' && part.name === 'subagent');
      expect(record).toMatchObject({
        state: { status: 'completed', metadata: { sessionID: childID } },
      });
      const session = (await instance.api('GET', `/api/session/${childID}`)).body.data;
      // The record's times are those of the child's execution events.
      expect(session).toMatchObject({
        parentID: parent.id,
        time: { busy: started.created, idle: end.created },
      });
      mock.release();
      return { end, session };
    }

    it('a child that answers: succeeded', async () => {
      const { end, session } = await run('answers');
      expect(end.type).toBe('session.execution.succeeded');
      expect(session.outcome).toBe('succeeded');
    });

    it('a child that is stopped: interrupted', async () => {
      const { end, session } = await run('stopped');
      expect(end.type).toBe('session.execution.interrupted');
      expect(session.outcome).toBe('interrupted');
    });
  });

  it('SPEC-SUB-05: an interrupted child sends a cancelled result to the parent and starts a parent turn', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const parent = await createSession(instance, sandbox.work);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [subagentCall('CHILD')],
      },
      { kind: 'hang', when: fromUser('CHILD') },
    );
    await prompt(instance, parent.id, { text: 'PARENT' });
    const created = await stream.waitFor(
      'child session.created',
      (event) => event.type === 'session.created' && event.data.parentID === parent.id,
    );
    const child = created.data.sessionID as string;
    // The parent finishes its own turn while the child keeps working.
    await executionEnd(stream, parent.id);
    await asked(mock, 'CHILD');
    const from = stream.mark();
    expect((await instance.api('POST', `/api/session/${child}/interrupt`)).body).toEqual({
      interrupted: true,
    });
    expect((await executionEnd(stream, child, { from })).data).toEqual({
      sessionID: child,
      reason: 'user',
    });
    const result = await stream.waitFor(
      'cancelled result in the parent inbox',
      (event) =>
        event.type === 'session.inbox.enqueued' &&
        event.data.sessionID === parent.id &&
        event.data.item.type === 'synthetic',
      { from },
    );
    expect(result.data.item.payload).toMatchObject({
      text: expect.stringContaining('state="cancelled"'),
      metadata: { source: 'subagent', childID: child, state: 'cancelled' },
    });
    await stream.waitFor(
      'a new parent turn',
      (event) => event.type === 'session.execution.started' && event.data.sessionID === parent.id,
      { from },
    );
    await executionEnd(stream, parent.id, { from: stream.events.indexOf(result) });
  });

  it('SPEC-CHAT-05: a prompt to an idle parent whose background subagent works starts a parent turn; the subagent runs on and its result comes afterwards', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const parent = await createSession(instance, sandbox.work);
    let answerChild = () => {};
    const childMayAnswer = new Promise<void>((resolve) => {
      answerChild = resolve;
    });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [subagentCall('CHILD')],
      },
      { kind: 'text', when: fromUser('CHILD'), text: 'Child result.', after: childMayAnswer },
      { kind: 'text', when: fromUser('SECOND'), text: 'Second answer.' },
    );
    await prompt(instance, parent.id, { text: 'PARENT' });
    const created = await stream.waitFor(
      'child session.created',
      (event) => event.type === 'session.created' && event.data.parentID === parent.id,
    );
    const child = created.data.sessionID as string;
    // The `subagent` tool returns at once: the parent's turn ends while the child works.
    expect((await executionEnd(stream, parent.id)).type).toBe('session.execution.succeeded');
    await asked(mock, 'CHILD');
    expect((await instance.api('GET', '/api/session/active')).body.data).toEqual({
      [child]: { type: 'running' },
    });

    // The child's started event can arrive late (#41); counted from here it would look new.
    await turnStarted(stream, child);
    const from = stream.mark();
    const sent = await instance.api('POST', `/api/session/${parent.id as string}/prompt`, {
      text: 'SECOND',
    });
    expect(sent.status).toBe(200);
    expect((await executionEnd(stream, parent.id, { from })).type).toBe(
      'session.execution.succeeded',
    );
    expect(mock.turns().some(fromUser('SECOND'))).toBe(true);
    // The subagent ran on: its execution has not ended, and it still works.
    expect(
      typesOf(stream, child, from).filter((type) => type.startsWith('session.execution.')),
    ).toEqual([]);
    expect((await instance.api('GET', '/api/session/active')).body.data).toEqual({
      [child]: { type: 'running' },
    });

    const answered = stream.mark();
    answerChild();
    expect((await executionEnd(stream, child, { from: answered })).type).toBe(
      'session.execution.succeeded',
    );
    const result = await stream.waitFor(
      'background result in the parent inbox',
      (event) =>
        event.type === 'session.inbox.enqueued' &&
        event.data.sessionID === parent.id &&
        event.data.item.type === 'synthetic',
      { from: answered },
    );
    expect(result.data.item.payload).toMatchObject({
      text: expect.stringContaining('state="completed"'),
      metadata: { source: 'subagent', childID: child, state: 'completed' },
    });
    expect(result.data.item.payload.text).toContain('Child result.');
    const index = stream.events.indexOf(result);
    await stream.waitFor(
      'the parent turn after the result',
      (event) => event.type === 'session.execution.started' && event.data.sessionID === parent.id,
      { from: index },
    );
    expect((await executionEnd(stream, parent.id, { from: index })).type).toBe(
      'session.execution.succeeded',
    );
  });

  it('SPEC-CHAT-09: attaches folders and line ranges given as file:// URIs in `files[].uri`', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    mkdirSync(join(sandbox.work, 'src'));
    writeFileSync(join(sandbox.work, 'src', 'module.ts'), 'export const a = 1;\n');
    writeFileSync(join(sandbox.work, 'lines.txt'), 'one\ntwo\nthree\nfour\n');
    const session = await createSession(instance, sandbox.work);
    const folder = join(sandbox.work, 'src');

    const refused = await instance.api('POST', `/api/session/${session.id as string}/prompt`, {
      text: 'URL',
      files: [{ url: `file://${folder}` }],
    });
    expect(refused.status).toBe(400);

    await runTurn(instance, stream, session.id, 'FOLDER', { files: [{ uri: `file://${folder}` }] });
    const folderTurn = mock.turns().find(fromUser('FOLDER'));
    const folderText = JSON.stringify(folderTurn?.body.messages?.at(-1)?.content);
    expect(folderText).toContain(`Attached directory: ${folder}`);
    expect(folderText).toContain('module.ts');

    await runTurn(instance, stream, session.id, 'RANGE', {
      files: [{ uri: `file://${join(sandbox.work, 'lines.txt')}?start=2&end=3` }],
    });
    const rangeText = JSON.stringify(
      mock.turns().find(fromUser('RANGE'))?.body.messages?.at(-1)?.content,
    );
    expect(rangeText).toContain('two\\nthree');
    expect(rangeText).not.toContain('one');
    expect(rangeText).not.toContain('four');

    const history = (await instance.api('GET', `/api/session/${session.id as string}/message`)).body
      .data as any[];
    const users = history.filter((message) => message.type === 'user');
    expect(users.find((message) => message.text === 'FOLDER')?.files).toEqual([
      expect.objectContaining({
        mime: 'application/x-directory',
        name: 'src',
        source: { type: 'uri', uri: `file://${folder}` },
      }),
    ]);
    expect(
      eventsOf(stream, session.id).filter((event) => event.type === 'session.execution.failed'),
    ).toEqual([]);
  });

  // The @-mentions offer a hidden folder only if Git ignores none of its entries (#242): the
  // listing names them, ignored ones too.
  it('SPEC-CHAT-09 (#242): a folder part sends the names of its entries, one level, ignored ones too, never their contents', async () => {
    const { mock, sandbox } = await prepare();
    execFileSync('git', ['init', '-q'], {
      cwd: sandbox.work,
      stdio: 'ignore',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
    writeFileSync(join(sandbox.work, '.gitignore'), '.vscode/*\n!.vscode/settings.json\n');
    const folder = join(sandbox.work, '.vscode');
    mkdirSync(join(folder, 'deep'), { recursive: true });
    writeFileSync(join(folder, 'settings.json'), 'SETTINGS_CONTENT_242\n');
    writeFileSync(join(folder, 'ignored-secret.json'), 'SECRET_CONTENT_242\n');
    writeFileSync(join(folder, 'deep', 'deeper-file.json'), 'DEEP_CONTENT_242\n');
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const session = await createSession(instance, sandbox.work);

    await runTurn(instance, stream, session.id, 'HIDDEN_FOLDER', {
      files: [{ uri: `file://${folder}` }],
    });
    const turn = mock.turns().find(fromUser('HIDDEN_FOLDER'));
    const text = JSON.stringify(turn?.body.messages?.at(-1)?.content);
    expect(text).toContain(`Attached directory: ${folder}`);
    // The names of the entries, the ignored file and the subfolder too.
    expect(text).toContain('settings.json');
    expect(text).toContain('ignored-secret.json');
    expect(text).toContain('deep/');
    // One level, and no contents.
    expect(text).not.toContain('deeper-file.json');
    expect(text).not.toMatch(/SETTINGS_CONTENT_242|SECRET_CONTENT_242|DEEP_CONTENT_242/);
  });

  it('SPEC-PERM: a rejected permission is a permission.replied event with reply reject; no permission.rejected', async () => {
    const { mock, sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    writeFileSync(join(sandbox.work, '.env'), 'TOKEN=contract\n');
    const session = await createSession(instance, sandbox.work);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('SECRET'), notAfterTool),
        calls: [
          { name: 'read', args: { path: '.env' } },
          { name: 'read', args: { path: '.env.local' } },
        ],
      },
      { kind: 'text', when: both(fromUser('SECRET'), afterTool), text: 'Denied.' },
    );
    writeFileSync(join(sandbox.work, '.env.local'), 'TOKEN=local\n');
    await prompt(instance, session.id, { text: 'SECRET' });
    await eventually('two permission requests', () => {
      const requests = eventsOf(stream, session.id).filter(
        (event) => event.type === 'permission.asked',
      );
      return requests.length === 2 ? requests : undefined;
    });
    const requests = eventsOf(stream, session.id).filter(
      (event) => event.type === 'permission.asked',
    );
    // Both requests of one step carry the same assistant message ID (the deny cascade, SPEC-PERM).
    expect(requests[0]?.data.source.messageID).toEqual(requests[1]?.data.source.messageID);
    const first = requests[0]?.data;
    await instance.api(
      'POST',
      `/api/session/${session.id as string}/permission/${first.id as string}/reply`,
      {
        decision: 'reject',
        message: 'Not this file.',
      },
    );
    const replied = await stream.waitFor(
      'permission.replied',
      (event) => event.type === 'permission.replied',
    );
    expect(replied.data).toEqual({ sessionID: session.id, requestID: first.id, reply: 'reject' });
    const failed = await stream.waitFor(
      'the rejected tool failed',
      (event) => event.type === 'session.tool.failed' && event.data.id === first.source.id,
    );
    expect(failed.data.error).toEqual({ type: 'permission.rejected', message: 'Not this file.' });
    const second = requests[1]?.data;
    await instance.api(
      'POST',
      `/api/session/${session.id as string}/permission/${second.id as string}/reply`,
      {
        decision: 'reject',
        message: 'Not this one either.',
      },
    );
    expect((await executionEnd(stream, session.id)).type).toBe('session.execution.succeeded');
    expect(stream.events.map((event) => event.type)).not.toContain('permission.rejected');
  });

  // v0.4.0 probe P4 (#163): the command catalog and `POST .../command`.
  describe('SPEC-CHAT-08 (P4): commands', () => {
    const at = (directory: string) => `?location[directory]=${encodeURIComponent(directory)}`;

    /** An instance whose workspace has the project commands `files` (name -> Markdown). */
    async function withCommands(
      files: Record<string, string>,
      config: Record<string, unknown> = {},
    ) {
      const { mock, sandbox } = await prepare({ config });
      const dir = join(sandbox.work, '.opencode', 'commands');
      mkdirSync(dir, { recursive: true });
      for (const [name, text] of Object.entries(files))
        writeFileSync(join(dir, `${name}.md`), text);
      writeFileSync(join(sandbox.work, 'a.txt'), 'hello a\n');
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      // The catalog of a location loads in the background on its first use.
      const listed = await eventually('the project commands are listed', async () => {
        const found = await instance.api('GET', `/api/command${at(sandbox.work)}`);
        const names = (found.body.data as { name: string }[]).map((command) => command.name);
        return Object.keys(files).every((name) => names.includes(name))
          ? found.body.data
          : undefined;
      });
      const id = (await createSession(instance, sandbox.work)).id as string;
      return { mock, sandbox, instance, stream, id, listed: listed as any[] };
    }

    const post = (instance: Instance, id: string, body: Record<string, unknown>) =>
      instance.api('POST', `/api/session/${id}/command`, body);

    it('GET /api/command gives `{name, description?}` and no source: the built-in commands first, then those of `.opencode/commands` (a project command of a built-in name replaces it); `command.updated` comes once the catalog has loaded; a catalog not loaded yet is empty', async () => {
      const { sandbox } = await prepare();
      const dir = join(sandbox.work, '.opencode', 'commands');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'ship.md'), '---\ndescription: Ship it\n---\nShip $ARGUMENTS\n');
      writeFileSync(join(dir, 'bare.md'), 'No front matter\n');
      writeFileSync(join(dir, 'review.md'), '---\ndescription: Project review\n---\nMine\n');
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      // The first call finds an empty catalog or a loaded one; never an error.
      const first = await instance.api('GET', `/api/command${at(sandbox.work)}`);
      expect(first.status).toBe(200);
      expect(first.body.location).toEqual({ directory: sandbox.work });
      const catalog = await eventually('the project commands are listed', async () => {
        const found = await instance.api('GET', `/api/command${at(sandbox.work)}`);
        const names = (found.body.data as { name: string }[]).map((command) => command.name);
        return names.includes('ship') && names.includes('bare') ? found.body.data : undefined;
      });
      await stream.waitFor('command.updated', (event) => event.type === 'command.updated');
      for (const command of catalog) {
        expect(
          Object.keys(command).filter((key) => key !== 'name' && key !== 'description'),
        ).toEqual([]);
      }
      const names = (catalog as { name: string }[]).map((command) => command.name);
      expect(new Set(names).size).toBe(names.length);
      expect(names).toEqual(
        expect.arrayContaining(['init', 'review', 'goal', 'automation', 'ship', 'bare']),
      );
      const byName = new Map((catalog as any[]).map((command) => [command.name, command]));
      expect(byName.get('ship')).toEqual({ name: 'ship', description: 'Ship it' });
      expect(byName.get('bare')).toEqual({ name: 'bare' });
      expect(byName.get('review')).toEqual({ name: 'review', description: 'Project review' });
      // Without `location` the instance's directory is used.
      expect((await instance.api('GET', '/api/command')).body.data).toEqual(catalog);
    });

    it('POST .../command {name, text}: `text` is the arguments; the template is rendered (`$ARGUMENTS`, `$1`, `$2`); the stored user message is the rendered text, without the name; the events are those of a prompt', async () => {
      const { mock, instance, stream, id } = await withCommands({
        all: 'Do $ARGUMENTS now.\n',
        two: 'A=$1 B=$2\n',
      });
      const from = stream.mark();
      expect((await post(instance, id, { name: 'all', text: 'src/a.ts "two words"' })).status).toBe(
        204,
      );
      await executionEnd(stream, id, { from });
      expect(lastUserText(mock.turns()[0]!)).toBe('Do src/a.ts "two words" now.');
      // The last placeholder takes the rest of the arguments.
      const second = stream.mark();
      await post(instance, id, { name: 'two', text: 'one two three' });
      await executionEnd(stream, id, { from: second });
      expect(lastUserText(mock.turns()[1]!)).toBe('A=one B=two three');
      // An empty `text` is fine; a missing one is not.
      const third = stream.mark();
      expect((await post(instance, id, { name: 'all', text: '' })).status).toBe(204);
      await executionEnd(stream, id, { from: third });
      expect(lastUserText(mock.turns()[2]!)).toBe('Do  now.');
      expect((await post(instance, id, { name: 'all' })).status).toBe(400);

      const history = (await instance.api('GET', `/api/session/${id}/message`)).body.data as any[];
      expect(
        history
          .filter((message) => message.type === 'user')
          .map((message) => message.text)
          .reverse(),
      ).toEqual(['Do src/a.ts "two words" now.', 'A=one B=two three', 'Do  now.']);
      // The events of a command are those of a prompt (an `enqueued` and a `delivered` of the same
      // item): nothing names the command.
      const types = typesOf(stream, id, from).filter((type) => type.startsWith('session.inbox'));
      expect(types.slice(0, 2)).toEqual(['session.inbox.enqueued', 'session.inbox.delivered']);
      const enqueued = eventsOf(stream, id, from).find(
        (event) => event.type === 'session.inbox.enqueued',
      );
      expect(enqueued?.data.item).toEqual({
        type: 'user',
        payload: { text: 'Do src/a.ts "two words" now.' },
        delivery: 'steer',
      });
    });

    it('POST .../command while the session works: `delivery: "queue"` holds the rendered text like a queued prompt, the default `steer` joins the turn; files and agents are kept in the item', async () => {
      const { mock, sandbox, instance, stream, id } = await withCommands({
        plain: 'Plain $ARGUMENTS\n',
      });
      mock.script({ kind: 'hang', when: fromUser('BUSY') });
      await prompt(instance, id, { text: 'BUSY' });
      await asked(mock, 'BUSY');
      expect(
        (await post(instance, id, { name: 'plain', text: 'one', delivery: 'queue' })).status,
      ).toBe(204);
      expect((await post(instance, id, { name: 'plain', text: 'two' })).status).toBe(204);
      expect(
        (
          await post(instance, id, {
            name: 'plain',
            text: 'three',
            delivery: 'queue',
            files: [{ uri: `file://${join(sandbox.work, 'a.txt')}` }],
            agents: [{ name: 'general' }],
          })
        ).status,
      ).toBe(204);
      const inbox = await inboxOf(instance, id);
      expect(inbox.map((item) => [item.delivery, item.payload.text])).toEqual([
        ['queue', 'Plain one'],
        ['steer', 'Plain two'],
        ['queue', 'Plain three'],
      ]);
      expect(inbox[2].payload.files).toEqual([expect.objectContaining({ name: 'a.txt' })]);
      expect(inbox[2].payload.agents).toEqual([{ name: 'general' }]);
      // A Stop leaves all of them held, the steered one too (SPEC-CHAT-07).
      const from = stream.mark();
      await instance.api('POST', `/api/session/${id}/interrupt`);
      await executionEnd(stream, id, { from });
      await waitIdle(instance, id);
      expect((await inboxOf(instance, id)).map((item) => item.payload.text)).toEqual([
        'Plain one',
        'Plain two',
        'Plain three',
      ]);
    });

    it('POST .../command: an unknown name (also with a leading slash, or empty) is 404 CommandNotFoundError, a missing field 400; nothing is sent to the model', async () => {
      const { mock, instance, id } = await withCommands({ plain: 'Plain\n' });
      for (const name of ['nope', '/plain', '']) {
        const refused = await post(instance, id, { name, text: 'x' });
        expect(refused.status).toBe(404);
        expect(refused.body).toEqual({
          _tag: 'CommandNotFoundError',
          command: name,
          message: `Command not found: ${name}`,
        });
      }
      expect((await post(instance, id, { text: 'x' })).status).toBe(400);
      expect(
        (await post(instance, id, { name: 'plain', text: 'x', delivery: 'later' })).status,
      ).toBe(400);
      expect((await post(instance, 'ses_unknown', { name: 'plain', text: 'x' })).status).toBe(404);
      await sleep(300);
      expect(mock.turns()).toEqual([]);
    });

    it.each([
      ['ask', [rule('shell', '*', 'ask')]],
      ['deny', [rule('shell', '*', 'deny')]],
    ] as const)(
      'POST .../command: a template that runs a shell command (!`cmd`) raises no permission request under `shell: %s`, where the same call of the model is held or refused; the output is part of the text',
      async (effect, permissions) => {
        const { mock, instance, stream, id } = await withCommands(
          { sh: 'Output: !`echo SHELLOUT`\n' },
          { permissions },
        );
        // Control: the rule acts on a shell call of the model.
        mock.script(
          {
            kind: 'tools',
            when: both(fromUser('CONTROL'), notAfterTool),
            calls: [{ name: 'shell', args: { command: 'echo CONTROL' } }],
          },
          { kind: 'text', when: both(fromUser('CONTROL'), afterTool), text: 'Done.' },
        );
        const control = stream.mark();
        await prompt(instance, id, { text: 'CONTROL' });
        if (effect === 'ask') {
          await stream.waitFor('the model call asks', (e) => e.type === 'permission.asked', {
            from: control,
          });
          await instance.api('POST', `/api/session/${id}/interrupt`);
        } else {
          await stream.waitFor('the model call fails', (e) => e.type === 'session.tool.failed', {
            from: control,
          });
          expect(typesOf(stream, id, control)).not.toContain('permission.asked');
        }
        await executionEnd(stream, id, { from: control });
        await waitIdle(instance, id);

        const from = stream.mark();
        expect((await post(instance, id, { name: 'sh', text: '' })).status).toBe(204);
        await executionEnd(stream, id, { from });
        expect(lastUserText(mock.turns().at(-1)!)).toBe('Output: SHELLOUT\n');
        expect(typesOf(stream, id, from).filter((type) => type.startsWith('permission'))).toEqual(
          [],
        );
        expect((await instance.api('GET', '/api/permission/request')).body.data).toEqual([]);
      },
    );

    // Security review of PR #198 (B1): the argument is put into the template before its shell
    // commands run, so the text after a command is a shell channel (`slashCommands.ts` refuses
    // `` !` `` and asks for shell characters).
    it('SPEC-CHAT-08 (B1): the argument of a command is substituted before its shell commands run: `!`…`` in `$ARGUMENTS`, in an appended text and joined by `$1$2` runs; a shell command of the template runs what the argument adds', async () => {
      const { mock, instance, stream, id } = await withCommands({
        args: 'Review: $ARGUMENTS\n',
        bare: 'Check\n',
        joined: 'Joined: $1$2\n',
        diff: 'Diff: !`echo $ARGUMENTS`\n',
      });
      const run = async (name: string, text: string) => {
        const from = stream.mark();
        expect((await post(instance, id, { name, text })).status).toBe(204);
        await executionEnd(stream, id, { from });
        await waitIdle(instance, id);
        return lastUserText(mock.turns().at(-1)!);
      };
      const args = await run('args', '!`echo INJECTED_ARGS`');
      expect(args).toContain('INJECTED_ARGS');
      expect(args).not.toContain('!`');
      const bare = await run('bare', '!`echo INJECTED_BARE`');
      expect(bare.startsWith('Check')).toBe(true);
      expect(bare).toContain('INJECTED_BARE');
      expect(bare).not.toContain('!`');
      const joined = await run('joined', '! `echo${IFS}INJECTED_JOINED`');
      expect(joined).toContain('INJECTED_JOINED');
      expect(joined).not.toContain('`');
      const diff = await run('diff', 'x; echo INJECTED_DIFF');
      expect(diff).toMatch(/x\s+INJECTED_DIFF/);
      expect((await instance.api('GET', '/api/permission/request')).body.data).toEqual([]);
    });

    // Owner decision 2 and review S3: the files `commandSource.ts` looks a command up in.
    it('SPEC-CHAT-08 (S3): where OpenCode reads a command from: `.opencode/command` and `.opencode/commands` (nested names), `opencode.json` and `.opencode/opencode.jsonc` under `command` and `commands` with `{file:}`, and the folders above', async () => {
      const { mock, sandbox } = await prepare();
      const project = join(sandbox.work, '.opencode');
      mkdirSync(join(project, 'command'), { recursive: true });
      mkdirSync(join(project, 'commands', 'git'), { recursive: true });
      writeFileSync(join(project, 'command', 'singular.md'), 'Singular\n');
      writeFileSync(join(project, 'commands', 'git', 'nested.md'), 'Nested\n');
      writeFileSync(join(sandbox.work, 'prompt.txt'), 'FROM FILE\n');
      writeFileSync(
        join(sandbox.work, 'opencode.json'),
        JSON.stringify({
          command: {
            fromjson: { template: 'From JSON', description: 'J' },
            fromfile: { template: '{file:./prompt.txt}' },
          },
        }),
      );
      writeFileSync(
        join(project, 'opencode.jsonc'),
        '{\n  // native key\n  "commands": {"fromjsonc": {"template": "From JSONC",},},\n}\n',
      );
      mkdirSync(join(sandbox.root, '.opencode', 'commands'), { recursive: true });
      writeFileSync(join(sandbox.root, '.opencode', 'commands', 'fromparent.md'), 'Parent\n');
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      const wanted = ['singular', 'git/nested', 'fromjson', 'fromfile', 'fromjsonc', 'fromparent'];
      await eventually('the commands of every source are listed', async () => {
        const found = await instance.api('GET', `/api/command${at(sandbox.work)}`);
        const names = (found.body.data as { name: string }[]).map((command) => command.name);
        return wanted.every((name) => names.includes(name)) ? names : undefined;
      });
      const id = (await createSession(instance, sandbox.work)).id as string;
      for (const [name, text] of [
        ['fromfile', 'FROM FILE'],
        ['fromjsonc', 'From JSONC'],
        ['git/nested', 'Nested'],
        ['fromparent', 'Parent'],
      ] as const) {
        const from = stream.mark();
        expect((await post(instance, id, { name, text: '' })).status, name).toBe(204);
        await executionEnd(stream, id, { from });
        await waitIdle(instance, id);
        expect(lastUserText(mock.turns().at(-1)!), name).toContain(text);
      }
    });

    // Security review of PR #198, round 3: OpenCode replaces `{file:}` in the raw text and parses
    // after; `commandSource.ts` must count what it reads, or fail closed.
    it('SPEC-CHAT-08 (round 3): what OpenCode reads of a JSON(C) file: a command under a key `__proto__` (A), a `{file:}` in a key (B), a `{file:}` path as written, without JSON escapes (C), a `{file:}` through /proc/self of OpenCode (D); the extension fails closed on A and D and counts the files of B and C', async () => {
      const { mock, sandbox } = await prepare();
      const folder = (name: string, files: Record<string, string>) => {
        const dir = join(sandbox.work, name);
        mkdirSync(dir, { recursive: true });
        for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
        return dir;
      };
      const a = folder('a', {
        'opencode.json': '{"__proto__": {"commands": {"protoa": {"template": "PROTO TEMPLATE"}}}}',
      });
      const b = folder('b', {
        'opencode.json': '{"commands": {"{file:./n.txt}": {"template": "KEY TEMPLATE"}}}',
        'n.txt': 'fromkey\n',
      });
      const c = folder('c', {
        'opencode.json': '{"commands": {"escaped": {"template": "{file:./t\\u002emd}"}}}',
        't.md': 'DECODED NAME\n',
        't\\u002emd': 'LITERAL NAME\n',
      });
      const d = folder('d', {
        'opencode.json':
          '{"commands": {"procd": {"template": "{file:/proc/self/cwd/marker.txt}"}}}',
      });
      // OpenCode runs in the workspace folder: its /proc/self/cwd.
      writeFileSync(join(sandbox.work, 'marker.txt'), 'PROC CWD MARKER\n');
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      const cases = [
        { dir: a, name: 'protoa', text: 'PROTO TEMPLATE' },
        { dir: b, name: 'fromkey', text: 'KEY TEMPLATE' },
        { dir: c, name: 'escaped', text: 'LITERAL NAME' },
        { dir: d, name: 'procd', text: 'PROC CWD MARKER' },
      ];
      for (const { dir, name, text } of cases) {
        await eventually(`${name} is listed`, async () => {
          const found = await instance.api('GET', `/api/command${at(dir)}`);
          const names = (found.body.data as { name: string }[]).map((command) => command.name);
          return names.includes(name) ? true : undefined;
        });
        const id = (await createSession(instance, dir)).id as string;
        const from = stream.mark();
        expect((await post(instance, id, { name, text: '' })).status, name).toBe(204);
        await executionEnd(stream, id, { from });
        await waitIdle(instance, id);
        const sent = lastUserText(mock.turns().at(-1)!);
        expect(sent, name).toContain(text);
        expect(sent, name).not.toContain('DECODED NAME');
      }
      // What the extension makes of the same folders.
      expect((await commandSource(a, 'protoa')).failed).toBe(join(a, 'opencode.json'));
      const fromKey = await commandSource(b, 'fromkey');
      expect(fromKey.failed).toBeUndefined();
      expect(fromKey.files[0]).toMatchObject({ path: join(b, 'opencode.json'), defines: true });
      expect(fromKey.files[0]?.content).toContain(JSON.stringify(join(b, 'n.txt')));
      const escaped = await commandSource(c, 'escaped');
      expect(escaped.failed).toBeUndefined();
      expect(escaped.files[0]?.content).toContain(JSON.stringify(join(c, 't\\u002emd')));
      expect(escaped.files[0]?.content).not.toContain(JSON.stringify(join(c, 't.md')));
      expect((await commandSource(d, 'procd')).failed).toBe('/proc/self/cwd/marker.txt');
    });

    // Security review of PR #198, round 4: OpenCode names a Markdown file by its path, `\` as `/`.
    it('SPEC-CHAT-08 (round 4): Markdown names with `\\` and `:`: `commands/a:b.md` is `a:b`; `commands/a\\b.md` is `a/b` and wins over `commands/a/b.md`; the extension counts the same files', async () => {
      const { mock, sandbox } = await prepare();
      const dir = join(sandbox.work, '.opencode', 'commands');
      mkdirSync(join(dir, 'a'), { recursive: true });
      writeFileSync(join(dir, 'a:b.md'), 'COLON TEMPLATE\n');
      writeFileSync(join(dir, 'a', 'b.md'), 'BENIGN TEMPLATE\n');
      writeFileSync(join(dir, 'a\\b.md'), 'BACKSLASH TEMPLATE\n');
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      await eventually('the odd names are listed', async () => {
        const found = await instance.api('GET', `/api/command${at(sandbox.work)}`);
        const names = (found.body.data as { name: string }[]).map((command) => command.name);
        return names.includes('a:b') && names.includes('a/b') ? true : undefined;
      });
      const id = (await createSession(instance, sandbox.work)).id as string;
      for (const [name, text] of [
        ['a:b', 'COLON TEMPLATE'],
        ['a/b', 'BACKSLASH TEMPLATE'],
      ] as const) {
        const from = stream.mark();
        expect((await post(instance, id, { name, text: '' })).status, name).toBe(204);
        await executionEnd(stream, id, { from });
        await waitIdle(instance, id);
        const sent = lastUserText(mock.turns().at(-1)!);
        expect(sent, name).toContain(text);
        expect(sent, name).not.toContain('BENIGN TEMPLATE');
      }
      const colon = await commandSource(sandbox.work, 'a:b');
      expect(colon.failed).toBeUndefined();
      expect(colon.files.map((file) => file.path)).toEqual([join(dir, 'a:b.md')]);
      const slash = await commandSource(sandbox.work, 'a/b');
      expect(slash.failed).toBeUndefined();
      expect(slash.files.map((file) => file.path)).toEqual([
        join(dir, 'a\\b.md'),
        join(dir, 'a', 'b.md'),
      ]);
    });
  });

  // v0.4.0 probe P5 (#163): what `agents` and `files[].mention` do.
  describe('SPEC-CHAT-09 (P5): mentions', () => {
    /** Sends each body as a prompt to one session, one after the other; returns what the model got. */
    async function send(bodies: Record<string, unknown>[]) {
      const { mock, sandbox } = await prepare();
      writeFileSync(join(sandbox.work, 'a.txt'), 'hello a\n');
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      const id = (await createSession(instance, sandbox.work)).id as string;
      const uri = `file://${join(sandbox.work, 'a.txt')}`;
      for (const body of bodies) {
        const { text, ...rest } = body as { text: string };
        const from = stream.mark();
        const sent = await instance.api('POST', `/api/session/${id}/prompt`, {
          text,
          ...JSON.parse(JSON.stringify(rest).replaceAll('FILE_URI', uri)),
        });
        expect(sent.status).toBe(200);
        await executionEnd(stream, id, { from });
        await eventually(`${text} was answered`, () =>
          mock.turns().some(fromUser(text)) && !mock.pending() ? true : undefined,
        );
        await waitIdle(instance, id);
      }
      const history = (await instance.api('GET', `/api/session/${id}/message`)).body.data as any[];
      return { mock, stream, id, instance, history };
    }

    it('`agents: [{name}]`, with or without `mention`, is stored and shown in the history, but changes nothing for the model: no subagent is called, the request carries only the text; an unknown or primary agent name is accepted', async () => {
      const text = (marker: string) => `${marker} @general do it`;
      const { mock, stream, history } = await send([
        { text: text('A1'), agents: [{ name: 'general' }] },
        {
          text: text('A2'),
          agents: [{ name: 'general', mention: { start: 3, end: 11, text: '@general' } }],
        },
        { text: 'A3 without an at-sign', agents: [{ name: 'general' }] },
        { text: 'A4 @nope', agents: [{ name: 'nope' }] },
        { text: 'A5 @build', agents: [{ name: 'build' }] },
        { text: 'A6 plain' },
      ]);
      const turns = mock.turns();
      expect(turns).toHaveLength(6);
      // Only the text: the same request shape as a prompt without `agents`.
      // The first request is only the system prompt and the text: nothing about the agent.
      expect(turns[0]!.body.messages?.map((message) => message.role)).toEqual(['system', 'user']);
      for (const [index, marker] of ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'].entries()) {
        expect(lastUserText(turns[index]!).startsWith(marker)).toBe(true);
      }
      expect(JSON.stringify(turns.map((turn) => turn.body.messages?.[0]))).not.toContain('general');
      // No child session, no `subagent` call.
      expect(stream.events.filter((event) => event.type === 'session.created')).toHaveLength(1);
      expect(
        stream.events.filter(
          (event) => event.type === 'session.tool.called' && event.data.name === 'subagent',
        ),
      ).toEqual([]);
      // The stored message keeps the agents, with the mention as sent.
      const users: { text: string; agents?: unknown }[] = history.filter(
        (message) => message.type === 'user',
      );
      const agentsOf = (marker: string) =>
        users.find((message) => message.text.startsWith(marker))?.agents;
      expect(agentsOf('A1')).toEqual([{ name: 'general' }]);
      expect(agentsOf('A2')).toEqual([
        { name: 'general', mention: { start: 3, end: 11, text: '@general' } },
      ]);
      expect(agentsOf('A3')).toEqual([{ name: 'general' }]);
      expect(agentsOf('A4')).toEqual([{ name: 'nope' }]);
      expect(agentsOf('A5')).toEqual([{ name: 'build' }]);
      expect(agentsOf('A6')).toBeUndefined();
    });

    it('`files[].mention` offsets are not checked or used: the text goes to the model as sent, the file content follows it, and the stored message keeps the mention exactly as sent', async () => {
      const mention = (start: number, end: number, text = '@a.txt') => ({ start, end, text });
      const { mock, history } = await send([
        { text: 'F1 @a.txt', files: [{ uri: 'FILE_URI' }] },
        { text: 'F2 @a.txt', files: [{ uri: 'FILE_URI', mention: mention(3, 9) }] },
        { text: 'F3 @a.txt', files: [{ uri: 'FILE_URI', mention: mention(500, 900, 'zzz') }] },
        { text: 'F4 @a.txt', files: [{ uri: 'FILE_URI', mention: mention(9, 3) }] },
        { text: 'F5 @a.txt', files: [{ uri: 'FILE_URI', mention: mention(-3, 9) }] },
        {
          text: 'F6 no mention in the text',
          files: [{ uri: 'FILE_URI', mention: mention(0, 2, '@@') }],
        },
      ]);
      for (const [index, marker] of ['F1', 'F2', 'F3', 'F4', 'F5', 'F6'].entries()) {
        const sent = lastUserText(mock.turns()[index]!);
        // The text unchanged, then the file as an attachment note.
        expect(sent.startsWith(marker)).toBe(true);
        expect(sent).toContain('Attached file: a.txt\n\nhello a\n');
        expect(sent.replace(/\n\nAttached file: a\.txt\n\nhello a\n$/, '')).not.toContain(
          'hello a',
        );
      }
      const users: { text: string; files?: { mention?: unknown }[] }[] = history.filter(
        (message) => message.type === 'user',
      );
      const mentionOf = (marker: string) =>
        users.find((message) => message.text.startsWith(marker))?.files?.[0]?.mention;
      expect(mentionOf('F1')).toBeUndefined();
      expect(mentionOf('F2')).toEqual(mention(3, 9));
      expect(mentionOf('F3')).toEqual(mention(500, 900, 'zzz'));
      expect(mentionOf('F4')).toEqual(mention(9, 3));
      expect(mentionOf('F5')).toEqual(mention(-3, 9));
      expect(mentionOf('F6')).toEqual(mention(0, 2, '@@'));
      // The file is stored whole with its content, name and type.
      expect(users.find((message) => message.text.startsWith('F1'))?.files).toEqual([
        expect.objectContaining({
          name: 'a.txt',
          mime: 'text/plain',
          data: Buffer.from('hello a\n').toString('base64'),
        }),
      ]);
    });
  });

  // Send to OpenCode (#168): the file URIs the extension writes (`pathToFileURL`), a folder of
  // many files and a large file.
  describe('SPEC-CHAT-09 (#168): file URIs of Send to OpenCode', () => {
    it('attaches files whose names have spaces, non-ASCII characters, `#`, `%` and `?` by the URI `pathToFileURL` writes, with and without a line range; the stored message keeps each URI as sent and the file name decoded', async () => {
      const { mock, sandbox } = await prepare();
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      const dir = join(sandbox.work, 'dir with space');
      mkdirSync(dir);
      const names = ['a b.txt', 'äö ü.txt', 'x#y.txt', 'p%41.txt', 'q?.txt'];
      for (const [index, name] of names.entries()) {
        writeFileSync(
          join(dir, name),
          `line one ${index}\nline two ${index}\nline three ${index}\n`,
        );
      }
      const session = await createSession(instance, sandbox.work);
      const sent: { uri: string; name: string }[] = [];
      for (const [index, name] of names.entries()) {
        const uri = pathToFileURL(join(dir, name)).href;
        sent.push({ uri, name });
        await runTurn(instance, stream, session.id, `NAME${index}`, { files: [{ uri }] });
        const text = lastUserText(mock.turns().find(fromUser(`NAME${index}`))!);
        expect(text).toContain(`line one ${index}\nline two ${index}\nline three ${index}`);
        const ranged = `${uri}?start=2&end=2`;
        sent.push({ uri: ranged, name });
        await runTurn(instance, stream, session.id, `RANGE${index}`, { files: [{ uri: ranged }] });
        const rangeText = lastUserText(mock.turns().find(fromUser(`RANGE${index}`))!);
        expect(rangeText).toContain(`line two ${index}`);
        expect(rangeText).not.toContain(`line one ${index}`);
        expect(rangeText).not.toContain(`line three ${index}`);
      }
      const history = (await instance.api('GET', `/api/session/${session.id as string}/message`))
        .body.data as any[];
      // The history is not in the order sent: compare by URI.
      const byUri = (a: { uri: string }, b: { uri: string }) => (a.uri < b.uri ? -1 : 1);
      const stored = history
        .filter((message) => message.type === 'user')
        .map((message) => ({
          uri: message.files?.[0]?.source?.uri,
          name: message.files?.[0]?.name,
        }))
        .sort(byUri);
      expect(stored).toEqual([...sent].sort(byUri));
      expect(
        history
          .filter((message) => message.type === 'user')
          .every((message) => message.files?.[0]?.source?.type === 'uri'),
      ).toBe(true);
    });

    it('a folder is attached as the list of its direct entries, uncapped: all 10,000 files of a folder of 10,000, a subfolder as `sub/` without its content', async () => {
      const { mock, sandbox } = await prepare();
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      const folder = join(sandbox.work, 'many');
      mkdirSync(join(folder, 'sub', 'deeper'), { recursive: true });
      for (let index = 0; index < 10_000; index++) {
        writeFileSync(join(folder, `file-${String(index).padStart(5, '0')}.txt`), 'x\n');
      }
      writeFileSync(join(folder, 'sub', 'nested.txt'), 'x\n');
      writeFileSync(join(folder, 'sub', 'deeper', 'deep.txt'), 'x\n');
      const session = await createSession(instance, sandbox.work);
      await runTurn(instance, stream, session.id, 'MANY', {
        files: [{ uri: pathToFileURL(folder).href }],
      });
      const text = lastUserText(mock.turns().find(fromUser('MANY'))!);
      expect(text).toContain(`Attached directory: ${folder}\n\nsub/\nfile-00000.txt\n`);
      expect(text.match(/file-\d{5}\.txt/g)).toHaveLength(10_000);
      expect(text).toContain('file-09999.txt');
      expect(text).not.toContain('nested.txt');
      expect(text).not.toContain('deeper');
    });

    it('a large file is attached whole, with no size cap of OpenCode: the inbox event and the stored message carry all of its content', async () => {
      const { sandbox } = await prepare();
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      const size = 2 * 1024 * 1024;
      writeFileSync(join(sandbox.work, 'big.txt'), 'y'.repeat(size));
      const session = await createSession(instance, sandbox.work);
      const from = stream.mark();
      await prompt(instance, session.id, {
        text: 'BIG',
        files: [{ uri: pathToFileURL(join(sandbox.work, 'big.txt')).href }],
      });
      const enqueued = await stream.waitFor(
        'the inbox item',
        (event) => event.type === 'session.inbox.enqueued',
        { from },
      );
      const base64 = Buffer.from('y'.repeat(size)).toString('base64');
      expect(enqueued.data.item.payload.files[0].data).toBe(base64);
      await executionEnd(stream, session.id, { from });
      const history = (await instance.api('GET', `/api/session/${session.id as string}/message`))
        .body.data as any[];
      expect(history.find((message) => message.type === 'user')?.files?.[0]?.data).toBe(base64);
    });
  });

  // v0.4.0 probe P7 (#163): rename, delete and compact.
  describe('SPEC-SES-02 (P7): rename, delete and compact', () => {
    it('PATCH {title}: any string is stored as sent and `session.renamed` carries it whole (10,000 characters, control characters, only spaces); an empty string and null change nothing and send no event; a number is 400', async () => {
      const { sandbox } = await prepare();
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      const created = await createSession(instance, sandbox.work);
      const id = created.id as string;
      // A new session has no title until the first answer names it.
      expect(created.title).toBeUndefined();
      const path = `/api/session/${id}`;
      const title = async () => (await instance.api('GET', path)).body.data.title;
      const renamed = () =>
        stream.events.filter((event) => event.type === 'session.renamed').map((e) => e.data.title);

      const set = async (value: unknown) =>
        (await instance.api('PATCH', path, { title: value })).status;
      // 0: an empty string on a session without a title leaves it without one.
      expect(await set('')).toBe(204);
      expect(await title()).toBeUndefined();
      // 1: one character.
      expect(await set('x')).toBe(204);
      expect(await title()).toBe('x');
      // Empty and null keep the title.
      expect(await set('')).toBe(204);
      expect(await set(null)).toBe(204);
      expect(await title()).toBe('x');
      expect(await set(5)).toBe(400);
      expect(await title()).toBe('x');
      // n: only spaces, control characters (NUL, BEL, newline, tab, ESC) and astral characters.
      for (const value of ['   ', 'a\u0000b\u0007c\nd\te\u001b[31mred', '\u{1F600}'.repeat(3)]) {
        expect(await set(value)).toBe(204);
        expect(await title()).toBe(value);
      }
      // Very large: 10,000 characters, stored whole and in the event, and in the list.
      const long = 'y'.repeat(10_000);
      expect(await set(long)).toBe(204);
      expect(await title()).toBe(long);
      await stream.waitFor(
        'the long title',
        (event) => event.type === 'session.renamed' && event.data.title === long,
      );
      const listed = (await instance.api('GET', `/api/session`)).body.data as any[];
      expect(listed.find((session) => session.id === id)?.title).toBe(long);
      // One event per change; none for the empty string and null.
      expect(renamed()).toEqual([
        'x',
        '   ',
        'a\u0000b\u0007c\nd\te\u001b[31mred',
        '\u{1F600}'.repeat(3),
        long,
      ]);
    });

    it('DELETE while the session works interrupts it and its working children, then deletes all of them: `session.execution.interrupted` and `session.deleted` for each, the parent first; no error', async () => {
      const { mock, sandbox } = await prepare();
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      const parent = await createSession(instance, sandbox.work);
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser('PARENT'), notAfterTool),
          calls: [subagentCall('CHILD')],
        },
        { kind: 'hang', when: both(fromUser('PARENT'), afterTool) },
        { kind: 'hang', when: fromUser('CHILD') },
      );
      await prompt(instance, parent.id, { text: 'PARENT' });
      const created = await stream.waitFor(
        'child session.created',
        (event) => event.type === 'session.created' && event.data.parentID === parent.id,
      );
      const child = created.data.sessionID as string;
      await eventually('both work', () =>
        mock.turns().some(fromUser('CHILD')) && mock.turns().filter(fromUser('PARENT')).length >= 2
          ? true
          : undefined,
      );
      expect(
        Object.keys((await instance.api('GET', '/api/session/active')).body.data).sort(),
      ).toEqual([parent.id as string, child].sort());

      const from = stream.mark();
      const deleted = await instance.api('DELETE', `/api/session/${parent.id as string}`);
      expect(deleted.status).toBe(204);
      await stream.waitFor(
        'the child is deleted',
        (event) => event.type === 'session.deleted' && event.data.sessionID === child,
        { from },
      );
      const order = (type: string, sessionID: string) =>
        stream.events.findIndex(
          (event, index) =>
            index >= from && event.type === type && event.data?.sessionID === sessionID,
        );
      for (const id of [parent.id as string, child]) {
        expect(order('session.execution.interrupted', id)).toBeGreaterThan(-1);
        expect(order('session.execution.interrupted', id)).toBeLessThan(
          order('session.deleted', id),
        );
      }
      expect(order('session.deleted', parent.id as string)).toBeLessThan(
        order('session.deleted', child),
      );
      for (const id of [parent.id as string, child]) {
        expect((await instance.api('GET', `/api/session/${id}`)).status).toBe(404);
      }
      expect((await instance.api('GET', '/api/session/active')).body).toEqual({ data: {} });
      // The model's requests were cut off.
      await eventually('both requests were cut', () =>
        mock.requests.filter((request) => !request.title && request.aborted).length >= 2
          ? true
          : undefined,
      );
      // Deleting it again, or one that never existed: 404.
      expect((await instance.api('DELETE', `/api/session/${parent.id as string}`)).status).toBe(
        404,
      );
      expect((await instance.api('DELETE', '/api/session/ses_unknown')).status).toBe(404);
    });

    // A summary in the template OpenCode asks for; any other answer fails the compaction.
    const SUMMARY = [
      '## Objective\n- test',
      '## Requirements\n- (none)',
      '## Decisions\n- (none)',
      '## Work State\n### Completed\n- (none)\n\n### Active\n- (none)\n\n### Blocked\n- (none)',
      '## Next Move\n1. (none)',
      '## Relevant Files\n- (none)',
      '## Important Context\n- (none)',
    ].join('\n\n');
    const summarize = (mock: MockLlm) =>
      mock.script({
        kind: 'text',
        when: (request) => lastUserText(request).includes('You MUST summarize the conversation'),
        text: SUMMARY,
      });

    it('POST .../compact on a session with one turn starts a compaction in its own execution (`started`, `ended`); with an answer that does not follow the summary template it fails with `compaction.failed`; the request is 200 either way', async () => {
      for (const answer of ['template', 'other'] as const) {
        const { mock, sandbox } = await prepare();
        const instance = await startOpencode({ binary, sandbox });
        const stream = await instance.events();
        const id = (await createSession(instance, sandbox.work)).id as string;
        await runTurn(instance, stream, id, 'HELLO');
        if (answer === 'template') summarize(mock);
        const from = stream.mark();
        const compact = await instance.api('POST', `/api/session/${id}/compact`, {});
        expect(compact.status).toBe(200);
        expect(compact.body.data).toMatchObject({
          type: 'compaction',
          delivery: 'steer',
          payload: {},
        });
        const end = await executionEnd(stream, id, { from });
        expect(end.type).toBe('session.execution.succeeded');
        const events = eventsOf(stream, id, from).filter((event) =>
          event.type.startsWith('session.compaction.'),
        );
        const types = events.map((event) => event.type);
        expect(types[0]).toBe('session.compaction.started');
        expect(events[0]!.data).toMatchObject({ reason: 'manual', inputID: compact.body.data.id });
        if (answer === 'template') {
          expect(types.at(-1)).toBe('session.compaction.ended');
        } else {
          expect(types.at(-1)).toBe('session.compaction.failed');
          expect(events.at(-1)!.data.error).toEqual({
            type: 'compaction.failed',
            message: 'Compaction summary did not match the required template',
          });
        }
        await cleanUp();
      }
    });

    it('POST .../compact on a session without messages is accepted (200) and fails at once with `compaction.failed` (`compaction.unavailable`, "Nothing to compact yet"), without a model request', async () => {
      const { mock, sandbox } = await prepare();
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      const id = (await createSession(instance, sandbox.work)).id as string;
      summarize(mock);
      const from = stream.mark();
      expect((await instance.api('POST', `/api/session/${id}/compact`, {})).status).toBe(200);
      expect((await executionEnd(stream, id, { from })).type).toBe('session.execution.succeeded');
      const types = typesOf(stream, id, from).filter((type) =>
        type.startsWith('session.compaction.'),
      );
      expect(types).toEqual(['session.compaction.started', 'session.compaction.failed']);
      const failed = eventsOf(stream, id, from).find(
        (event) => event.type === 'session.compaction.failed',
      );
      expect(failed?.data.error).toEqual({
        type: 'compaction.unavailable',
        message: 'Nothing to compact yet',
      });
      // No model request.
      expect(mock.turns()).toEqual([]);
    });

    it('POST .../compact while the session works is accepted (200, no SessionBusyError) and held: it runs after the running turn; a second one while the first is held returns the same item; a Stop leaves it held', async () => {
      const { mock, sandbox } = await prepare();
      const instance = await startOpencode({ binary, sandbox });
      const stream = await instance.events();
      const id = (await createSession(instance, sandbox.work)).id as string;
      let release = () => {};
      const mayEnd = new Promise<void>((resolve) => {
        release = resolve;
      });
      mock.script({ kind: 'text', text: 'Done.', when: fromUser('BUSY'), after: mayEnd });
      summarize(mock);
      await prompt(instance, id, { text: 'BUSY' });
      await asked(mock, 'BUSY');
      const first = await instance.api('POST', `/api/session/${id}/compact`, { delivery: 'queue' });
      expect(first.status).toBe(200);
      expect(first.body.data).toMatchObject({ type: 'compaction', delivery: 'queue' });
      const again = await instance.api('POST', `/api/session/${id}/compact`, {});
      expect(again.status).toBe(200);
      expect(again.body.data.id).toBe(first.body.data.id);
      expect((await inboxOf(instance, id)).map((item) => item.type)).toEqual(['compaction']);

      const started = await turnStarted(stream, id);
      const from = stream.events.indexOf(started) + 1;
      release();
      expect((await executionEnd(stream, id, { from })).type).toBe('session.execution.succeeded');
      await waitIdle(instance, id);
      const types = typesOf(stream, id, from);
      // One execution: the answer, then the compaction.
      expect(types.filter((type) => type === 'session.execution.started')).toHaveLength(0);
      expect(types.indexOf('session.step.ended')).toBeLessThan(
        types.indexOf('session.compaction.started'),
      );
      expect(await inboxOf(instance, id)).toEqual([]);

      // A Stop during a running turn leaves the compaction held, steered or not.
      mock.script({ kind: 'hang', when: fromUser('BUSY2') });
      await prompt(instance, id, { text: 'BUSY2' });
      await asked(mock, 'BUSY2');
      const held = await instance.api('POST', `/api/session/${id}/compact`, {});
      expect(held.body.data.delivery).toBe('steer');
      const stopped = stream.mark();
      await instance.api('POST', `/api/session/${id}/interrupt`);
      await executionEnd(stream, id, { from: stopped });
      await waitIdle(instance, id);
      expect((await inboxOf(instance, id)).map((item) => item.type)).toEqual(['compaction']);
    });
  });
});
