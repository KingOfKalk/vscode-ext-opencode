// Probes for the open spec items about sessions (overview §7 OS-1, OS-2; SPEC-INST-07, SPEC-CHAT-07,
// SPEC-CHAT-09, SPEC-SUB-05). Each pins the behaviour the specs now rely on and fails when a
// version changes it.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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
import { afterTool, both, fromUser, type MockLlm, notAfterTool } from './mock-llm';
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
});
