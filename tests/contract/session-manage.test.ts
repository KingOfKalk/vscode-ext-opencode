// Rename, Delete and Compact (SPEC-SES-02, FR-SES-02, FR-SES-06, FR-SES-11) against the released
// OpenCode binaries and the mock LLM: the extension's SessionManager and ChatActionRunner on its own
// stack (stack.ts), with nothing faked but the model.
import { afterEach, describe, expect, it } from 'vitest';
import { ChatActionRunner } from '../../src/chat/actions';
import { viewUsage } from '../../src/chat/view';
import { SessionManager } from '../../src/sessions/manage';
import { compactedOf } from '../../src/store/model';
import { format } from '../unit/l10n-format';
import { cleanUp } from './harness';
import { fromUser } from './mock-llm';
import { closeStacks, connect, idle, newSession, type Setup, until } from './stack';
import { TARGETS } from './versions';

afterEach(async () => {
  await closeStacks();
  await cleanUp();
});

const SUMMARY_PROMPT = 'You MUST use this format for your response';
/** OpenCode's request for a compaction summary. */
const summaryRequest = (request: { text: string }) =>
  request.text.includes(SUMMARY_PROMPT) || fromUser(SUMMARY_PROMPT)(request as never);
/** A summary in OpenCode's template: one of its headings is enough. */
const SUMMARY = '## Objective\nAnswer the question.';

/** The manager and the actions as the extension wires them. */
function managerOf(setup: Setup): { manager: SessionManager; actions: ChatActionRunner } {
  const { connection, store, lines } = setup;
  const log = {
    debug: (message: string) => lines.push(`debug ${message}`),
    warn: (message: string) => lines.push(`warn ${message}`),
  };
  const client = () => (connection.state === 'connected' ? connection.client : undefined);
  const actions = new ChatActionRunner({ store, client, log, t: format });
  const manager = new SessionManager({
    store,
    client,
    stop: (sessionID) => actions.cancel(sessionID),
    log,
    t: format,
  });
  return { manager, actions };
}

/** `count` sessions below `parent`, each created by the connection's own client. */
async function children(setup: Setup, parent: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let index = 0; index < count; index++) {
    const created = await setup.connection.client?.createSession({
      parentID: parent,
      location: { directory: setup.sandbox.work },
    });
    const id = created?.id;
    if (typeof id !== 'string') throw new Error('no child created');
    ids.push(id);
  }
  await until('the store knows the children', () =>
    ids.every((id) => setup.store.session(id) !== undefined),
  );
  return ids;
}

describe.each(TARGETS)('OpenCode $version: rename, delete and compact', ({ binary, version }) => {
  it('SPEC-SES-02 Rename: the new title reaches the store; a rename from the TUI does too; an empty title changes nothing', async () => {
    const setup = await connect(binary, version);
    const { manager } = managerOf(setup);
    const id = await newSession(setup);
    expect(await manager.rename(id, '  A new\ttitle ‮ ')).toEqual({ ok: true });
    await until('the store has the title', () => setup.store.session(id)?.title === 'A new title');
    expect(manager.titleOf(id)).toBe('A new title');

    await setup.second().updateSession(id, { title: 'Renamed by the TUI' });
    await until('the store has the TUI title', () => manager.titleOf(id) === 'Renamed by the TUI');

    // Refused before it is sent: OpenCode would answer 204 and change nothing.
    for (const title of ['', '   ', '\u0007\n']) {
      expect(await manager.rename(id, title)).toEqual({
        ok: false,
        error: 'The title must not be empty.',
      });
    }
    expect(await manager.rename(id, 'x'.repeat(201))).toMatchObject({ ok: false });
    expect(manager.titleOf(id)).toBe('Renamed by the TUI');

    // The longest title that is allowed (200 characters, emoji count once).
    const longest = '\u{1f680}'.repeat(200);
    expect(await manager.rename(id, longest)).toEqual({ ok: true });
    await until(
      'the store has the longest title',
      () => setup.store.session(id)?.title === longest,
    );
    expect(manager.plan(id)?.title.length).toBeLessThan(longest.length);
    // Every line of the log: types only, never a title.
    expect(setup.lines.join('\n')).not.toContain('Renamed by the TUI');
  });

  it('SPEC-SES-02 Rename: a session deleted meanwhile is reported, nothing throws', async () => {
    const setup = await connect(binary, version);
    const { manager } = managerOf(setup);
    const id = await newSession(setup);
    await setup.second().deleteSession(id);
    await until('the store dropped it', () => setup.store.session(id) === undefined);
    expect(await manager.rename(id, 'Too late')).toEqual({
      ok: false,
      error: 'This session was deleted.',
    });
    expect(manager.plan(id)).toBeUndefined();
  });

  it.each([0, 1, 30])(
    'SPEC-SES-02 Delete, FR-SES-11: a session with %i child sessions is deleted with all of them',
    async (count) => {
      const setup = await connect(binary, version);
      const { manager } = managerOf(setup);
      const id = await newSession(setup);
      const kids = await children(setup, id, count);
      const other = await newSession(setup);
      expect(manager.plan(id)).toMatchObject({ children: count, busy: false });
      const outcome = await manager.delete(id);
      expect(outcome).toMatchObject({ ok: true });
      if (!outcome.ok) throw new Error('not deleted');
      expect(new Set(outcome.ids)).toEqual(new Set([id, ...kids]));
      await until('the store dropped the tree', () =>
        [id, ...kids].every((gone) => setup.store.session(gone) === undefined),
      );
      expect(setup.store.session(other)).toBeDefined();
      // A second Delete of the same session: it is gone, no throw.
      expect(await manager.delete(id)).toEqual({ ok: false, error: 'This session was deleted.' });
    },
  );

  it('SPEC-SES-02 Delete: a session deleted from the TUI meanwhile counts as deleted (404)', async () => {
    const setup = await connect(binary, version);
    const id = await newSession(setup);
    const real = setup.connection.client;
    if (!real) throw new Error('no client');
    await setup.second().deleteSession(id);
    // The store may still know the session when Delete starts; the instance does not.
    const manager = new SessionManager({
      store: { session: () => ({ title: 'x' }), descendants: () => [], treeBusy: () => false },
      client: () => real,
      stop: () => Promise.resolve({ ok: true as const }),
      log: { debug: () => undefined, warn: () => undefined },
      t: format,
    });
    expect(await manager.delete(id)).toEqual({ ok: true, ids: [id] });
  });

  it('SPEC-SES-02 Delete, decision 7.2: a session that works is stopped first, then deleted', async () => {
    const setup = await connect(binary, version);
    const { store, mock } = setup;
    const { manager, actions } = managerOf(setup);
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    mock.script({ kind: 'partial', when: fromUser('LONG'), text: 'Working on it' });
    await actions.send(id, 'LONG');
    await until('the turn works', () => store.treeBusy(id));
    expect(manager.plan(id)).toMatchObject({ busy: true, children: 0 });
    const outcome = await manager.delete(id);
    expect(outcome).toEqual({ ok: true, ids: [id] });
    await until('the store dropped the session', () => store.session(id) === undefined);
    mock.release();
    actions.dispose();
  });

  it('SPEC-SES-02 Compact, FR-SES-06: an idle session compacts, the compacting flag shows meanwhile', async () => {
    const setup = await connect(binary, version);
    const { store, mock } = setup;
    const { manager, actions } = managerOf(setup);
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    mock.script({ kind: 'text', when: fromUser('HELLO'), text: 'Hello there.' });
    expect(await actions.send(id, 'HELLO')).toEqual({ ok: true });
    await until('the answer is complete', idle(setup, id));

    const seen: boolean[] = [];
    const subscription = store.onDidChange(() => seen.push(store.compacting(id)));
    mock.script({ kind: 'text', when: summaryRequest, text: SUMMARY });
    expect(await actions.compact(id)).toEqual({ ok: true });
    subscription.dispose();
    expect(seen).toContain(true);
    expect(store.compacting(id)).toBe(false);
    expect(store.compactionOf(id)).toBe('ended');
    expect(manager.plan(id)?.busy).toBe(false);
    actions.dispose();
  });

  it('SPEC-CHAT-14 (#192): a compaction leaves its summary as the context, the event and the history record both say so', async () => {
    const setup = await connect(binary, version);
    const { store, mock, connection } = setup;
    const { actions } = managerOf(setup);
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    mock.script({
      kind: 'text',
      when: fromUser('HELLO'),
      text: 'Hello there.',
      usage: { prompt_tokens: 5000, completion_tokens: 10 },
    });
    expect(await actions.send(id, 'HELLO')).toEqual({ ok: true });
    await until('the answer is complete', idle(setup, id));
    const record = () => {
      const found = store.session(id);
      if (!found) throw new Error('no session');
      return found;
    };
    // Before the compaction: the whole context of the answer (the limit may or may not be read yet).
    expect(viewUsage(store, id, record())?.context).toMatchObject({ used: 5010 });

    mock.script({
      kind: 'text',
      when: summaryRequest,
      text: SUMMARY,
      usage: { prompt_tokens: 5100, completion_tokens: 40 },
    });
    expect(await actions.compact(id)).toEqual({ ok: true });
    // The live event: the summary (its output tokens), not the old context the step held.
    expect(store.compactedContext(id)).toMatchObject({ used: 40 });
    expect(viewUsage(store, id, record())?.context).toMatchObject({ used: 40 });

    // The history record says the same: a window that opens later reads the same fill.
    const raw = (await connection.client?.messages(id)) ?? [];
    const compaction = raw.find((message) => message.type === 'compaction');
    expect(compaction).toMatchObject({ status: 'completed', tokens: { output: 40 } });
    store.applyHistory(id, raw, []);
    expect(store.messages(id).some((message) => compactedOf(message)?.used === 40)).toBe(true);
    expect(viewUsage(store, id, record())?.context).toMatchObject({ used: 40 });
    actions.dispose();
  });

  it('SPEC-SES-02 Compact: a summary out of the template fails the compaction, the error is shown, the flag is gone', async () => {
    const setup = await connect(binary, version);
    const { store, mock } = setup;
    const { actions } = managerOf(setup);
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    mock.script({ kind: 'text', when: fromUser('HELLO'), text: 'Hello there.' });
    await actions.send(id, 'HELLO');
    await until('the answer is complete', idle(setup, id));
    mock.script({ kind: 'text', when: summaryRequest, text: 'no template' });
    expect(await actions.compact(id)).toEqual({
      ok: false,
      error: 'The session was not compacted.',
    });
    expect(store.compactionOf(id)).toBe('failed');
    expect(store.compacting(id)).toBe(false);
    actions.dispose();
  });

  it('SPEC-SES-02 Compact: a session without messages says it was not compacted, it does not wait', async () => {
    const setup = await connect(binary, version);
    const { store } = setup;
    const { actions } = managerOf(setup);
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const started = Date.now();
    expect(await actions.compact(id)).toMatchObject({ ok: false });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(store.compacting(id)).toBe(false);
    actions.dispose();
  });
});
