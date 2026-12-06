// "Allow for this session" (SPEC-PERM-02 AC-2, #86) against the released OpenCode binaries and the
// mock LLM: the broker, the session grants, the modes and the responder on the extension's own
// stack (stack.ts), with nothing faked but the model. The grant is kept in the session's metadata,
// so a reloaded window has it; another session, and a subagent's session, still ask.
import { afterEach, describe, expect, it } from 'vitest';
import type { ApiClient } from '../../src/api/client';
import { Connection } from '../../src/api/connection';
import { isRecord, type Json } from '../../src/api/json';
import { ChatActionRunner } from '../../src/chat/actions';
import type { ViewTool } from '../../src/chat/protocol';
import { viewMessages, viewPending } from '../../src/chat/view';
import { Logger } from '../../src/log/logger';
import { PermissionBroker } from '../../src/permissions/broker';
import { CallLoader } from '../../src/permissions/calls';
import { parseGrants, SessionGrants } from '../../src/permissions/grants';
import { ApprovalModes, MetadataWriter } from '../../src/permissions/modes';
import { UnattendedResponder } from '../../src/permissions/unattended';
import type { PermissionRequest } from '../../src/store/model';
import { SessionStore } from '../../src/store/store';
import { format } from '../unit/l10n-format';
import { cleanUp } from './harness';
import { afterTool, both, fromUser, notAfterTool, type ToolCall } from './mock-llm';
import { closeStacks, connect, idle, newSession, type Setup, until } from './stack';
import { TARGETS } from './versions';

afterEach(async () => {
  await closeStacks();
  await cleanUp();
});

const shell = (command: string): ToolCall => ({ name: 'shell', args: { command } });
const subagentCall = (prompt: string): ToolCall => ({
  name: 'subagent',
  args: { agent: 'general', description: 'Child task', prompt },
});
const ASK_SHELL = { permissions: [{ action: 'shell', resource: '*', effect: 'ask' }] };

/**
 * One window of the extension on the stack: its store and connection (the stack's, or those of a
 * reloaded window), the chat actions, the broker with the session grants, the modes and the
 * responder, wired as extension.ts wires them.
 */
/** The workspace state of the grants, shared by the windows of one workspace. */
function workspaceOf() {
  let saved: unknown;
  return {
    load: () => saved,
    save: (next: unknown) => {
      saved = next;
    },
    get saved() {
      return saved;
    },
  };
}

function windowOf(
  setup: Setup,
  store: SessionStore = setup.store,
  connection = setup.connection,
  workspace = workspaceOf(),
) {
  const { lines } = setup;
  const client = () => (connection.state === 'connected' ? connection.client : undefined);
  const log = {
    debug: (message: string) => lines.push(`debug ${message}`),
    info: (message: string) => lines.push(`info ${message}`),
    warn: (message: string) => lines.push(`warn ${message}`),
  };
  const writer = new MetadataWriter(client);
  const grants = new SessionGrants({ store, log, persist: workspace });
  const actions = new ChatActionRunner({ store, client, log, t: format });
  const broker = new PermissionBroker({ store, client, log, t: format, grants });
  let optIns: Readonly<Record<string, number>> = {};
  const modes = new ApprovalModes({
    store,
    writer,
    log,
    optIns: {
      load: () => optIns,
      save: (next) => {
        optIns = { ...next };
      },
    },
  });
  const responder = new UnattendedResponder({ store, modes, broker, grants });
  // The tool calls of subagents' shell requests (#145), as extension.ts wires them.
  const calls = new CallLoader({ store, client, log, grants });
  return {
    actions,
    broker,
    grants,
    dispose: () => {
      calls.dispose();
      responder.dispose();
      modes.dispose();
      broker.dispose();
      grants.dispose();
      actions.dispose();
    },
  };
}

/** The tool calls of a session's history, as the chat editor shows them. */
const toolsOf = (store: SessionStore, sessionID: string): ViewTool[] =>
  viewMessages(store.messages(sessionID), format, store)
    .flatMap((message) => message.parts ?? [])
    .filter((part): part is ViewTool => part.kind === 'tool');

/** The metadata of a session as OpenCode has it. */
async function metadataOf(client: ApiClient, sessionID: string): Promise<Json> {
  const record = await client.session(sessionID);
  return isRecord(record?.metadata) ? record.metadata : {};
}

/** The one request pending in `sessionID`, waited for. */
async function askedIn(store: SessionStore, sessionID: string): Promise<PermissionRequest> {
  let found: PermissionRequest | undefined;
  await until(`a request of ${sessionID} is pending`, () => {
    found = store.permissions().find((request) => request.sessionID === sessionID);
    return found !== undefined;
  });
  if (!found) throw new Error('no request');
  return found;
}

describe.each(TARGETS)('OpenCode $version: Allow for this session', ({ binary, version }) => {
  it('SPEC-PERM-02 AC-2: a repeat in the same session needs no card; another session and a subagent ask again; no rule is saved', async () => {
    const setup = await connect(binary, version, { config: ASK_SHELL });
    const { store, mock } = setup;
    const id = await newSession(setup);
    const other = await newSession(setup);
    store.registerOpenSessions(() => [id, other]);
    const second = setup.second();
    await second.updateSession(id, { metadata: { 'other.client': { kept: true } } as never });
    await until('the store has the metadata', () =>
      isRecord(store.session(id)?.metadata['other.client']),
    );
    const window = windowOf(setup);
    mock.script(
      { kind: 'tools', when: both(fromUser('FIRST'), notAfterTool), calls: [shell('echo one')] },
      { kind: 'text', when: both(fromUser('FIRST'), afterTool), text: 'Ran one.' },
      { kind: 'tools', when: both(fromUser('REPEAT'), notAfterTool), calls: [shell('echo two')] },
      { kind: 'text', when: both(fromUser('REPEAT'), afterTool), text: 'Ran two.' },
      { kind: 'tools', when: both(fromUser('OTHER'), notAfterTool), calls: [shell('echo two')] },
      { kind: 'text', when: both(fromUser('OTHER'), afterTool), text: 'Ran in the other.' },
      {
        kind: 'tools',
        when: both(fromUser('PARENT'), notAfterTool),
        calls: [subagentCall('CHILD')],
      },
      { kind: 'text', when: fromUser('background-result'), text: 'Noted.' },
      { kind: 'text', when: both(fromUser('PARENT'), afterTool), text: 'Started.' },
      { kind: 'tools', when: both(fromUser('CHILD'), notAfterTool), calls: [shell('echo two')] },
      { kind: 'text', when: both(fromUser('CHILD'), afterTool), text: 'Child ran.' },
    );

    // The first: a card; Allow for this session replies `once` and keeps the grant.
    await window.actions.send(id, 'FIRST');
    const first = await askedIn(store, id);
    expect(first.save.length).toBeGreaterThan(0);
    expect(await window.broker.allowForSession(id, [first.id])).toEqual({ ok: true });
    await until('the turn ended', idle(setup, id));
    const kept = await metadataOf(second, id);
    expect(kept['other.client']).toEqual({ kept: true });
    // The grant is this window's: nothing is written to OpenCode.
    expect(kept['vscodeExt.grants']).toBeUndefined();
    expect(window.grants.count(id)).toEqual({ actions: 1, patterns: first.save.length });
    // The user answered it: no note.
    expect(toolsOf(store, id).map((tool) => tool.permissionNote)).toEqual([undefined]);

    // A repeat in the same session: no card, answered `once` with a note.
    await window.actions.send(id, 'REPEAT');
    await until('the repeat ended', () => mock.turns().some(both(fromUser('REPEAT'), afterTool)));
    await until(
      'the turn ended',
      () =>
        idle(setup, id)() &&
        toolsOf(store, id).length === 2 &&
        toolsOf(store, id).every((tool) => tool.status === 'completed'),
    );
    expect(toolsOf(store, id).map((tool) => [tool.status, tool.permissionNote])).toEqual([
      ['completed', undefined],
      ['completed', 'session-grant'],
    ]);

    // Another session asks again.
    await window.actions.send(other, 'OTHER');
    const elsewhere = await askedIn(store, other);
    expect(window.grants.covers(elsewhere)).toBe(false);
    expect(await window.broker.reply(other, elsewhere.id, 'once')).toEqual({ ok: true });
    await until('the other turn ended', idle(setup, other));

    // A subagent of the session asks again, whatever OpenCode copied into its metadata.
    await window.actions.send(id, 'PARENT');
    let childID = '';
    await until('the child asks', () => {
      const request = store
        .permissions()
        .find((each) => each.sessionID !== id && each.sessionID !== other);
      childID = request?.sessionID ?? '';
      return request !== undefined;
    });
    expect(store.descendants(id).map((session) => session.id)).toContain(childID);
    const child = await askedIn(store, childID);
    // Its call is loaded (#145): the card shows its whole command, and the parent's grant of
    // `echo *` still does not cover it.
    await until("the child's call is loaded", () => store.loadedCall(child) !== undefined);
    const childCard = viewPending(store, id).find((card) => card.id === child.id);
    expect(childCard?.commands?.[0]?.parts?.map((part) => part.text).join('')).toBe('echo two');
    expect(childCard?.commandsMissing).toBeUndefined();
    expect(window.grants.covers(child)).toBe(false);
    expect(await window.broker.reply(id, child.id, 'once')).toEqual({ ok: true });
    await until('the child ran its call', () =>
      mock.turns().some(both(fromUser('CHILD'), afterTool)),
    );
    await until('the child is idle', () => store.serverStatus(childID) === 'idle');

    // Never `always`, never a saved rule, and the log names no command.
    expect(setup.lines.filter((line) => /Replied always/.test(line))).toEqual([]);
    expect(setup.lines.filter((line) => /echo (one|two)/.test(line))).toEqual([]);
    expect(
      setup.lines.filter((line) => line.includes('automatically (session grant)')),
    ).toHaveLength(1);
    expect(
      await second
        .request('GET', '/api/permission/saved')
        .then((body) => (isRecord(body) && Array.isArray(body.data) ? body.data : [])),
    ).toEqual([]);
    window.dispose();
  }, 120_000);

  it('SPEC-PERM-02 AC-2: the grant survives a window reload; a request it covers is answered by the new window', async () => {
    const setup = await connect(binary, version, { config: ASK_SHELL });
    const { store, mock, lines } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const workspace = workspaceOf();
    const first = windowOf(setup, store, setup.connection, workspace);
    mock.script(
      { kind: 'tools', when: both(fromUser('BEFORE'), notAfterTool), calls: [shell('echo a')] },
      { kind: 'text', when: both(fromUser('BEFORE'), afterTool), text: 'Ran.' },
      { kind: 'tools', when: both(fromUser('AFTER'), notAfterTool), calls: [shell('echo b')] },
      { kind: 'text', when: both(fromUser('AFTER'), afterTool), text: 'Ran again.' },
    );
    await first.actions.send(id, 'BEFORE');
    const request = await askedIn(store, id);
    expect(await first.broker.allowForSession(id, [request.id])).toEqual({ ok: true });
    await until('the turn ended', idle(setup, id));
    first.dispose();
    // The reload: a new store and connection on the same OpenCode, from its snapshot.
    const logger = new Logger({
      trace: () => undefined,
      debug: (m) => lines.push(`debug ${m}`),
      info: (m) => lines.push(`info ${m}`),
      warn: (m) => lines.push(`warn ${m}`),
      error: (m) => lines.push(`error ${m}`),
    });
    const reloaded = new SessionStore(logger);
    const connection = new Connection({ source: setup.manager, store: reloaded, log: logger });
    try {
      await until('the new window is connected', () => connection.state === 'connected');
      await until('the new window knows the session', () => reloaded.session(id) !== undefined);
      reloaded.registerOpenSessions(() => [id]);
      // The workspace state keeps the grant; OpenCode has none.
      expect(reloaded.session(id)?.metadata['vscodeExt.grants']).toBeUndefined();
      expect(parseGrants(workspace.saved)).toEqual([
        { sessionID: id, action: 'shell', patterns: request.save },
      ]);
      const second = windowOf(setup, reloaded, connection, workspace);
      expect(second.grants.count(id)).toEqual({ actions: 1, patterns: request.save.length });
      await second.actions.send(id, 'AFTER');
      // The answer after the tool result: the new window answered the request by the grant.
      await until('the call ran', () => mock.turns().some(both(fromUser('AFTER'), afterTool)));
      await until(
        'the turn ended',
        () =>
          reloaded.serverStatus(id) === 'idle' &&
          toolsOf(reloaded, id).length > 0 &&
          toolsOf(reloaded, id).every((tool) => tool.status === 'completed'),
      );
      expect(reloaded.session(id)?.outcome).toBe('succeeded');
      // The reloaded window loads the latest turn; its call was answered by the grant.
      expect(toolsOf(reloaded, id).at(-1)?.permissionNote).toBe('session-grant');
      second.dispose();
    } finally {
      connection.dispose();
    }
  }, 120_000);

  it('#86: a command OpenCode checks only in part (`export X=1; npm test`) shows the card under a grant of the part', async () => {
    const setup = await connect(binary, version, { config: ASK_SHELL });
    const { store, mock } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const window = windowOf(setup);
    mock.script(
      { kind: 'tools', when: both(fromUser('GRANT'), notAfterTool), calls: [shell('npm test')] },
      { kind: 'text', when: both(fromUser('GRANT'), afterTool), text: 'Ran.' },
      {
        kind: 'tools',
        when: both(fromUser('EXPORT'), notAfterTool),
        calls: [shell('export X=1; npm test')],
      },
      { kind: 'text', when: both(fromUser('EXPORT'), afterTool), text: 'Ran too.' },
    );
    await window.actions.send(id, 'GRANT');
    const first = await askedIn(store, id);
    expect(first.save).toEqual(['npm test *']);
    expect(await window.broker.allowForSession(id, [first.id])).toEqual({ ok: true });
    await until('the turn ended', idle(setup, id));
    await window.actions.send(id, 'EXPORT');
    const request = await askedIn(store, id);
    // OpenCode asks for `npm test` only, which `npm test *` covers; the command is more.
    expect(request.resources).toEqual(['npm test']);
    // The card stays: give the responder time to answer if it wrongly would.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(store.permission(request.id)?.id).toBe(request.id);
    expect(window.grants.covers(request)).toBe(false);
    expect(await window.broker.reply(id, request.id, 'once')).toEqual({ ok: true });
    await until('the call ran', () => mock.turns().some(both(fromUser('EXPORT'), afterTool)));
    window.dispose();
  }, 120_000);

  it('#86: the card of a command runner (`env sh x`, saved as `env *`) offers no session grant, and the broker refuses one', async () => {
    const setup = await connect(binary, version, { config: ASK_SHELL });
    const { store, mock } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const window = windowOf(setup);
    mock.script({
      kind: 'tools',
      when: both(fromUser('RUNNER'), notAfterTool),
      calls: [shell('env sh x')],
    });
    await window.actions.send(id, 'RUNNER');
    const request = await askedIn(store, id);
    expect(request.save).toEqual(['env *']);
    const [card] = viewPending(store, id);
    expect(card?.id).toBe(request.id);
    expect(card?.canGrant).toBeUndefined();
    expect(window.grants.offers(request)).toBeUndefined();
    expect((await window.broker.allowForSession(id, [request.id])).ok).toBe(false);
    expect(window.grants.count(id)).toEqual({ actions: 0, patterns: 0 });
    expect(store.permission(request.id)?.id).toBe(request.id);
    expect(await window.broker.reply(id, request.id, 'reject')).toEqual({ ok: true });
    window.dispose();
  }, 120_000);

  it('#86: a grant another client wrote into the metadata counts for nothing', async () => {
    const setup = await connect(binary, version, { config: ASK_SHELL });
    const { store, mock } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const second = setup.second();
    await second.updateSession(id, {
      metadata: {
        'vscodeExt.grants': [{ sessionID: id, action: 'shell', patterns: ['echo *'] }],
      } as never,
    });
    await until('the store has the metadata', () =>
      Array.isArray(store.session(id)?.metadata['vscodeExt.grants']),
    );
    const window = windowOf(setup);
    mock.script(
      { kind: 'tools', when: both(fromUser('FOREIGN'), notAfterTool), calls: [shell('echo x')] },
      { kind: 'text', when: both(fromUser('FOREIGN'), afterTool), text: 'Ran.' },
    );
    await window.actions.send(id, 'FOREIGN');
    const request = await askedIn(store, id);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(store.permission(request.id)?.id).toBe(request.id);
    expect(window.grants.count(id)).toEqual({ actions: 0, patterns: 0 });
    expect(await window.broker.reply(id, request.id, 'once')).toEqual({ ok: true });
    await until('the call ran', () => mock.turns().some(both(fromUser('FOREIGN'), afterTool)));
    window.dispose();
  }, 120_000);
});
