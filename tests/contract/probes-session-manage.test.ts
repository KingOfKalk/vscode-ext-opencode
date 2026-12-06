// Probes for renaming, deleting and compacting a session (SPEC-SES-02, FR-SES-02, -06, -11; the
// plan of issue #15, finding P7). Each pins the behaviour the specs now rely on and fails when a
// version changes it.
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanUp,
  createSession,
  eventually,
  type Instance,
  prepare,
  prompt,
  runTurn,
  sleep,
  startOpencode,
  typesOf,
} from './harness';
import { fromUser } from './mock-llm';
import { TARGETS } from './versions';

afterEach(cleanUp);

const session = (id: string) => `/api/session/${id}`;

/** The summary request of a compaction: OpenCode's prompt asks for its template. */
const SUMMARY_PROMPT = 'You MUST use this format for your response';
const SUMMARY = '## Objective\nDo the thing.';

const titleOf = async (instance: Instance, id: string) =>
  (await instance.api('GET', session(id))).body.data.title as string | undefined;

describe.each(TARGETS)('OpenCode $version', ({ binary }) => {
  it('P7 rename: `title` is stored as sent (no trim, no cap, control characters kept); "" and null change nothing; the event carries the title', async () => {
    const { sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const created = await createSession(instance, sandbox.work, { title: 'First' });
    const id = created.id as string;
    const rename = async (title: unknown) => {
      const from = stream.mark();
      const result = await instance.api('PATCH', session(id), { title });
      // The stream is not ordered with the API responses (#41): look again after a moment.
      await sleep(300);
      const renamed = stream.events
        .slice(from)
        .filter((event) => event.type === 'session.renamed' && event.data.sessionID === id);
      return { status: result.status, renamed, stored: await titleOf(instance, id) };
    };

    // 1: a title and nothing else.
    const one = await rename('T');
    expect(one).toMatchObject({ status: 204, stored: 'T' });
    expect(one.renamed.map((event) => event.data.title)).toEqual(['T']);
    // Not trimmed, not normalised: the extension does that before it sends.
    expect((await rename('  padded  ')).stored).toBe('  padded  ');
    // Control characters, a newline, a bidi override and an escape sequence are kept as sent, and
    // the event carries them too (the extension strips them before it sends, and when it shows).
    const control = 'a\u0000b\nc\u202ed\u001b[31m';
    const dirty = await rename(control);
    expect(dirty.stored).toBe(control);
    expect(dirty.renamed.map((event) => event.data.title)).toEqual([control]);
    // 10,000 characters: no cap on the server side.
    const long = await rename('x'.repeat(10_000));
    expect(long.status).toBe(204);
    expect(long.stored).toHaveLength(10_000);
    expect(long.renamed.map((event) => (event.data.title as string).length)).toEqual([10_000]);

    // 0: "" and null are no rename: 204, the title stays, no event.
    for (const nothing of ['', null]) {
      const result = await rename(nothing);
      expect(result).toMatchObject({ status: 204, stored: 'x'.repeat(10_000) });
      expect(result.renamed).toEqual([]);
    }
    // A title that is no string is a 400; an unknown session a 404.
    expect((await rename(5)).status).toBe(400);
    const unknown = await instance.api('PATCH', session('ses_doesnotexist'), { title: 'x' });
    expect(unknown).toMatchObject({ status: 404, body: { _tag: 'SessionNotFoundError' } });
  });

  it('P7 delete: the session and every session below it go, one `session.deleted` each, in no fixed order; a second DELETE is a 404', async () => {
    const { sandbox } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const parent = (await createSession(instance, sandbox.work)).id as string;
    // 0 children: a single event.
    const lonely = (await createSession(instance, sandbox.work)).id as string;
    let from = stream.mark();
    expect((await instance.api('DELETE', session(lonely))).status).toBe(204);
    await stream.waitFor(
      'the lonely session was deleted',
      (event) => event.type === 'session.deleted' && event.data.sessionID === lonely,
      { from },
    );

    // 30 children, one of them with a child of its own.
    const children: string[] = [];
    for (let i = 0; i < 30; i++) {
      children.push(
        (await createSession(instance, sandbox.work, { parentID: parent })).id as string,
      );
    }
    const grandchild = (await createSession(instance, sandbox.work, { parentID: children[0] }))
      .id as string;
    const other = (await createSession(instance, sandbox.work)).id as string;
    from = stream.mark();
    expect((await instance.api('DELETE', session(parent))).status).toBe(204);
    await stream.waitFor(
      'the parent was deleted',
      (event) => event.type === 'session.deleted' && event.data.sessionID === parent,
      { from },
    );
    await sleep(300);
    const deleted = stream.events
      .slice(from)
      .filter((event) => event.type === 'session.deleted')
      .map((event) => event.data.sessionID as string);
    expect(new Set(deleted)).toEqual(new Set([parent, ...children, grandchild]));
    expect(deleted).toHaveLength(32);
    // Everything else is untouched.
    expect((await instance.api('GET', session(other))).status).toBe(200);
    for (const id of [parent, ...children, grandchild]) {
      expect((await instance.api('GET', session(id))).status).toBe(404);
    }
    const again = await instance.api('DELETE', session(parent));
    expect(again).toMatchObject({ status: 404, body: { _tag: 'SessionNotFoundError' } });
  });

  it('P7 delete: a session that works is no 409: it is interrupted (reason `user`), then deleted', async () => {
    const { sandbox, mock } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    mock.script({ kind: 'hang', when: fromUser('BUSY') });
    const from = stream.mark();
    await prompt(instance, id, { text: 'BUSY' });
    await stream.waitFor(
      'the turn started',
      (event) => event.type === 'session.execution.started' && event.data.sessionID === id,
      { from },
    );
    const started = stream.mark();
    expect((await instance.api('DELETE', session(id))).status).toBe(204);
    await eventually('the session was deleted', () =>
      typesOf(stream, id, started).includes('session.deleted') ? true : undefined,
    );
    const types = typesOf(stream, id, started);
    expect(types.indexOf('session.execution.interrupted')).toBeGreaterThanOrEqual(0);
    expect(types.indexOf('session.execution.interrupted')).toBeLessThan(
      types.indexOf('session.deleted'),
    );
    expect(
      stream.events.slice(started).find((event) => event.type === 'session.execution.interrupted')
        ?.data.reason,
    ).toBe('user');
    expect((await instance.api('GET', session(id))).status).toBe(404);
    mock.release();
  });

  it('P7 compact: an idle session compacts in its own execution (`compaction.started`, `.ended`, then `execution.succeeded`); while it works the item only waits in the inbox', async () => {
    const { sandbox, mock } = await prepare();
    const instance = await startOpencode({ binary, sandbox });
    const stream = await instance.events();
    const id = (await createSession(instance, sandbox.work)).id as string;
    await runTurn(instance, stream, id, 'HELLO');

    mock.script({
      kind: 'text',
      when: (request) => request.text.includes(SUMMARY_PROMPT) || fromUser(SUMMARY_PROMPT)(request),
      text: SUMMARY,
    });
    let from = stream.mark();
    const compacted = await instance.api('POST', `${session(id)}/compact`, {});
    expect(compacted.status).toBe(200);
    expect(compacted.body.data).toMatchObject({ type: 'compaction', delivery: 'steer' });
    await stream.waitFor(
      'the compaction execution ended',
      (event) => event.type === 'session.execution.succeeded' && event.data.sessionID === id,
      { from },
    );
    const types = typesOf(stream, id, from).filter((type) =>
      /^session\.(compaction\.(started|ended|failed)|execution\.(started|succeeded))$/.test(type),
    );
    expect(types).toEqual([
      'session.execution.started',
      'session.compaction.started',
      'session.compaction.ended',
      'session.execution.succeeded',
    ]);
    expect(
      stream.events.slice(from).find((event) => event.type === 'session.compaction.started')?.data
        .reason,
    ).toBe('manual');

    // While the session works: 200, and nothing compacts until the turn is over (a steered item
    // waits for the next step boundary), so the extension refuses instead of promising it.
    mock.script({ kind: 'hang', when: fromUser('BUSY') });
    from = stream.mark();
    await prompt(instance, id, { text: 'BUSY' });
    await stream.waitFor(
      'the turn started',
      (event) => event.type === 'session.execution.started' && event.data.sessionID === id,
      { from },
    );
    from = stream.mark();
    expect((await instance.api('POST', `${session(id)}/compact`, {})).status).toBe(200);
    await sleep(1_000);
    expect(typesOf(stream, id, from)).toEqual(['session.inbox.enqueued']);
    mock.release();
  });
});
