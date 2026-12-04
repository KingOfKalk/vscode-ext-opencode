// Unattended mode (SPEC-PERM-04, SPEC-CHG-11, FR-CHG-17.3) against the released OpenCode binaries
// and the mock LLM: the approval modes, the responder and the broker on the extension's own stack
// (stack.ts), with nothing faked but the model. The turns are told apart by the order of their
// events and requests (the mock LLM's log), never by timing.
import { afterEach, describe, expect, it } from 'vitest';
import { ApiClient } from '../../src/api/client';
import { Connection } from '../../src/api/connection';
import { isRecord, type Json } from '../../src/api/json';
import { ChatActionRunner } from '../../src/chat/actions';
import type { ViewTool } from '../../src/chat/protocol';
import { viewMessages } from '../../src/chat/view';
import { Logger } from '../../src/log/logger';
import { PermissionBroker } from '../../src/permissions/broker';
import { ApprovalModes, approvalOf, MetadataWriter, MODES_KEY } from '../../src/permissions/modes';
import { UnattendedResponder } from '../../src/permissions/unattended';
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
const rule = (action: string, effect: 'allow' | 'ask' | 'deny') => ({
  action,
  resource: '*',
  effect,
});

/**
 * One window of the extension on the stack: its store and connection (the stack's, or those of a
 * reloaded window), the chat actions, the broker, the approval modes and the responder.
 */
/** The workspace state of the opt-ins (SPEC-PERM-04), shared by the windows of one workspace. */
function workspaceOf() {
  let optIns: Readonly<Record<string, number>> = {};
  return {
    load: () => optIns,
    save: (next: Readonly<Record<string, number>>) => {
      optIns = { ...next };
    },
  };
}

function windowOf(
  setup: Setup,
  store: SessionStore = setup.store,
  connection = setup.connection,
  optIns = workspaceOf(),
) {
  const { lines } = setup;
  const client = () => (connection.state === 'connected' ? connection.client : undefined);
  const log = {
    debug: (message: string) => lines.push(`debug ${message}`),
    info: (message: string) => lines.push(`info ${message}`),
    warn: (message: string) => lines.push(`warn ${message}`),
  };
  const actions = new ChatActionRunner({ store, client, log, t: format });
  const broker = new PermissionBroker({ store, client, log, t: format });
  const modes = new ApprovalModes({ store, writer: new MetadataWriter(client), log, optIns });
  const responder = new UnattendedResponder({ store, modes, broker });
  return {
    actions,
    broker,
    modes,
    responder,
    dispose: () => {
      responder.dispose();
      modes.dispose();
      broker.dispose();
      actions.dispose();
    },
  };
}

/** The tool calls of a session's history, as the chat editor shows them. */
const toolsOf = (store: SessionStore, sessionID: string): ViewTool[] =>
  viewMessages(store.messages(sessionID), format, store)
    .flatMap((message) => message.parts ?? [])
    .filter((part): part is ViewTool => part.kind === 'tool');

/** The rules OpenCode saved for the project ("always"). */
async function savedRules(client: ApiClient): Promise<unknown[]> {
  const body = await client.request('GET', '/api/permission/saved');
  const data = isRecord(body) ? body.data : undefined;
  return Array.isArray(data) ? data : [];
}

/** The metadata of a session as OpenCode has it. */
async function metadataOf(client: ApiClient, sessionID: string): Promise<Json> {
  const record = await client.session(sessionID);
  return isRecord(record?.metadata) ? record.metadata : {};
}

describe.each(TARGETS)('OpenCode $version: unattended mode', ({ binary, version }) => {
  it('SPEC-PERM-04 AC-1: three shell commands with `shell: ask`, pending at the switch, are each approved `once`; no rule is saved, other metadata stays', async () => {
    const setup = await connect(binary, version, {
      config: { permissions: [rule('shell', 'ask')] },
    });
    const { store, mock } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const other = setup.second();
    // Another client's key, and the grants of a later version: the switch keeps them.
    await other.updateSession(id, {
      metadata: { 'other.client': { kept: true }, 'vscodeExt.grants': [] } as never,
    });
    await until('the store has the metadata', () =>
      isRecord(store.session(id)?.metadata['other.client']),
    );
    const window = windowOf(setup);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('UNATTENDED'), notAfterTool),
        calls: [shell('echo one'), shell('echo two'), shell('ls -la')],
      },
      { kind: 'text', when: both(fromUser('UNATTENDED'), afterTool), text: 'All three ran.' },
    );
    await window.actions.send(id, 'UNATTENDED');
    await until('three requests are pending', () => store.permissions().length === 3);
    // As configured: nothing is answered while they wait.
    expect(window.modes.mode(id)).toBe('asConfigured');
    expect(window.modes.pendingAt(id)).toBe(3);
    expect(await window.modes.set(id, 'unattended')).toEqual({ ok: true });
    await until('the turn ended', idle(setup, id));
    expect(store.session(id)?.outcome).toBe('succeeded');
    // The answer came after the tool results: the calls ran.
    expect(mock.turns().some(both(fromUser('UNATTENDED'), afterTool))).toBe(true);
    expect(toolsOf(store, id).map((tool) => [tool.status, tool.permissionNote])).toEqual([
      ['completed', 'unattended'],
      ['completed', 'unattended'],
      ['completed', 'unattended'],
    ]);
    const approved = setup.lines.filter((line) =>
      line.startsWith('info Approved permission request'),
    );
    expect(approved).toHaveLength(3);
    // The log names the tool and the request, never the command.
    for (const line of approved) expect(line).toMatch(/automatically \(unattended\): shell$/);
    expect(setup.lines.filter((line) => /echo one|echo two|ls -la/.test(line))).toEqual([]);
    expect(setup.lines.filter((line) => /Replied always/.test(line))).toEqual([]);
    expect(await savedRules(other)).toEqual([]);
    expect(await metadataOf(other, id)).toEqual({
      'other.client': { kept: true },
      'vscodeExt.grants': [],
      [MODES_KEY]: { approval: 'unattended' },
    });
    window.dispose();
  });

  // OpenCode 2.4.x has no `webfetch` tool (it offers edit, glob, grep, question, read, shell,
  // skill, subagent, websearch, write, ...): the deny rule of AC-2 is pinned with a `shell` rule,
  // the same mechanism. A call a deny rule covers never asks, so unattended never sees it.
  it('SPEC-PERM-04 AC-2: a deny rule stays a deny while unattended: no request reaches the extension, the asking call next to it is approved', async () => {
    const setup = await connect(binary, version, {
      config: {
        permissions: [
          rule('shell', 'ask'),
          { action: 'shell', resource: 'rm *', effect: 'deny' },
          rule('webfetch', 'deny'),
        ],
      },
    });
    const { store, mock } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const window = windowOf(setup);
    expect(await window.modes.set(id, 'unattended')).toEqual({ ok: true });
    await until('the mode is unattended', () => window.modes.isUnattended(id));
    const asked = new Set<string>();
    const subscription = store.onDidChange(() => {
      for (const request of store.permissions()) asked.add(request.resources.join(' '));
    });
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('DENIED'), notAfterTool),
        calls: [shell('rm -rf build'), shell('echo kept')],
      },
      { kind: 'text', when: both(fromUser('DENIED'), afterTool), text: 'One was denied.' },
    );
    await window.actions.send(id, 'DENIED');
    await until('the turn ended', idle(setup, id));
    subscription.dispose();
    expect([...asked]).toEqual(['echo kept']);
    expect(
      toolsOf(store, id).map((tool) => [tool.target, tool.status, tool.permissionNote]),
    ).toEqual([
      ['rm -rf build', 'error', undefined],
      ['echo kept', 'completed', 'unattended'],
    ]);
    expect(
      setup.lines.filter((line) => line.startsWith('info Approved permission request')),
    ).toHaveLength(1);
    expect(await savedRules(setup.second())).toEqual([]);
    window.dispose();
  });

  // Probe (2.4.x): OpenCode copies the metadata into a fork, its `session.forked` event does not
  // carry it. So a fork of an unattended session would run unattended after the next resync.
  it('SPEC-PERM-04: a fork of an unattended session never starts unattended: OpenCode copies the mode, the extension writes it as configured', async () => {
    const setup = await connect(binary, version);
    const { store, mock } = setup;
    const id = await newSession(setup);
    const window = windowOf(setup);
    mock.script({ kind: 'text', when: fromUser('FORK ME'), text: 'Forked soon.' });
    await window.actions.send(id, 'FORK ME');
    await until('the turn ended', idle(setup, id));
    expect(await window.modes.set(id, 'unattended')).toEqual({ ok: true });
    await until('the mode is unattended', () => window.modes.isUnattended(id));
    const other = setup.second();
    const body = await other.request('POST', `/api/session/${encodeURIComponent(id)}/fork`, {
      body: {},
    });
    const fork = isRecord(body) && isRecord(body.data) ? body.data : {};
    const forkID = typeof fork.id === 'string' ? fork.id : '';
    // What OpenCode does: the fork has the metadata of the session it was forked from.
    expect(fork.metadata).toEqual({ [MODES_KEY]: { approval: 'unattended' } });
    await until('the store knows the fork', () => store.session(forkID) !== undefined);
    // The write's `session.metadata.updated` reaches the store.
    await until('the fork has a mode', () => isRecord(store.session(forkID)?.metadata[MODES_KEY]));
    expect(await metadataOf(other, forkID)).toEqual({ [MODES_KEY]: { approval: 'asConfigured' } });
    expect(window.modes.isUnattended(forkID)).toBe(false);
    // The session it was forked from keeps its mode.
    expect(window.modes.isUnattended(id)).toBe(true);
    expect(approvalOf(await metadataOf(other, id))).toBe('unattended');
    window.dispose();
  });

  it('SPEC-PERM-04: another client setting unattended (a PATCH of the metadata) is not honoured: no automatic reply, the card waits for the user, who is told once', async () => {
    const setup = await connect(binary, version, {
      config: { permissions: [rule('shell', 'ask')] },
    });
    const { store, mock } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    const window = windowOf(setup);
    const told: (readonly string[])[] = [];
    window.modes.onDidWidenElsewhere((ids) => told.push(ids));
    const other = setup.second();
    await other.updateSession(id, {
      metadata: { [MODES_KEY]: { approval: 'unattended' } } as never,
    });
    await until('the window was told', () => told.length > 0);
    expect(told).toEqual([[id]]);
    expect(window.modes.isUnattended(id)).toBe(false);
    mock.script(
      {
        kind: 'tools',
        when: both(fromUser('ELSEWHERE'), notAfterTool),
        calls: [shell('echo elsewhere')],
      },
      { kind: 'text', when: both(fromUser('ELSEWHERE'), afterTool), text: 'Ran.' },
    );
    await window.actions.send(id, 'ELSEWHERE');
    await until('the request is pending', () => store.permissions().length === 1);
    const [request] = store.permissions();
    // The responder scans in a microtask after the store change that brought the request, so it
    // has run by now (`until` looks in later tasks); it queued nothing and sends nothing.
    await Promise.resolve();
    await until('the responder has nothing queued or on its way', () => !window.responder.busy);
    expect(store.permissions().map((each) => each.id)).toEqual([request?.id]);
    expect(
      setup.lines.filter((line) => line.startsWith('info Approved permission request')),
    ).toEqual([]);
    // The user answers the card.
    expect(await window.broker.reply(id, request?.id ?? '', 'once')).toEqual({ ok: true });
    await until('the turn ended', idle(setup, id));
    expect(toolsOf(store, id).map((tool) => tool.permissionNote)).toEqual([undefined]);
    expect(told).toEqual([[id]]);
    window.dispose();
  });

  it('FR-CHG-17.3: the mode survives a window reload; a request after it is approved by the new window', async () => {
    const setup = await connect(binary, version, {
      config: { permissions: [rule('shell', 'ask')] },
    });
    const { store, mock, lines } = setup;
    const id = await newSession(setup);
    store.registerOpenSessions(() => [id]);
    // The opt-in of the switch is kept in the workspace state: the reloaded window has it.
    const workspace = workspaceOf();
    const first = windowOf(setup, store, setup.connection, workspace);
    expect(await first.modes.set(id, 'unattended')).toEqual({ ok: true });
    await until('the mode is unattended', () => first.modes.isUnattended(id));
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
      const second = windowOf(setup, reloaded, connection, workspace);
      expect(second.modes.isUnattended(id)).toBe(true);
      await until('the flag is set', () => reloaded.hasFlag(id, 'unattended'));
      mock.script(
        {
          kind: 'tools',
          when: both(fromUser('AFTER'), notAfterTool),
          calls: [shell('echo after')],
        },
        { kind: 'text', when: both(fromUser('AFTER'), afterTool), text: 'Ran.' },
      );
      await second.actions.send(id, 'AFTER');
      await until(
        'the turn ended',
        () => reloaded.serverStatus(id) === 'idle' && reloaded.session(id)?.outcome !== undefined,
      );
      expect(reloaded.session(id)?.outcome).toBe('succeeded');
      expect(mock.turns().some(both(fromUser('AFTER'), afterTool))).toBe(true);
      expect(toolsOf(reloaded, id).map((tool) => tool.permissionNote)).toEqual(['unattended']);
      second.dispose();
    } finally {
      connection.dispose();
    }
  });
});
